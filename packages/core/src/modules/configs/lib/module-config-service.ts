import { LockMode } from '@mikro-orm/core'
import { raw, type EntityManager } from '@mikro-orm/postgresql'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'
import type { CacheStrategy } from '@open-mercato/cache'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ModuleConfig } from '../data/entities'
import { moduleConfigKeySchema } from '../data/validators'
import { compareConfigKeys, validateAndCloneFiniteJsonValue } from './instance-defaults'

const logger = createLogger('core:configs').child({ component: 'module-config-service' })

const CACHE_VERSION = 'v3'
const CACHE_TTL_MS = 60_000
const ADVISORY_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?::text, 0))'
const MODULE_CONFIGS_SCOPED_UNIQUE_CONSTRAINT = 'module_configs_scoped_unique'
const MODULE_CONFIGS_GLOBAL_UNIQUE_CONSTRAINT = 'module_configs_global_unique'

type CachePayload = {
  found: boolean
  record?: ModuleConfigRecord | null
}

const scopeKeyPart = (tenantId?: string | null) => (tenantId ?? 'global')

const cacheKey = (moduleId: string, name: string, tenantId?: string | null) =>
  `module-config:${CACHE_VERSION}:${moduleId}:${name}:${scopeKeyPart(tenantId)}`
const moduleTag = (moduleId: string) => `module-config:module:${moduleId}`

const resolveEm = (container: AppContainer): EntityManager | null => {
  try {
    return (container.resolve('em') as EntityManager)
  } catch {
    return null
  }
}

const resolveCache = (container: AppContainer): CacheStrategy | null => {
  try {
    return (container.resolve('cache') as CacheStrategy)
  } catch {
    return null
  }
}

const toRecord = (entity: ModuleConfig, source: ModuleConfigSource): ModuleConfigRecord => ({
  moduleId: entity.moduleId,
  name: entity.name,
  value: entity.valueJson ?? null,
  tenantId: entity.tenantId ?? null,
  organizationId: entity.organizationId ?? null,
  source,
  createdAt: entity.createdAt.toISOString(),
  updatedAt: entity.updatedAt.toISOString(),
})

const readCache = async (
  cache: CacheStrategy | null,
  key: string,
  tenantId: string | null,
): Promise<CachePayload | null> => {
  if (!cache) return null
  try {
    const cached = await runWithCacheTenant(tenantId, () => cache.get(key))
    if (cached && typeof cached === 'object' && 'found' in cached) {
      return cached as CachePayload
    }
  } catch {}
  return null
}

const writeCache = async (
  cache: CacheStrategy | null,
  key: string,
  payload: CachePayload,
  moduleId: string,
  tenantId: string | null,
) => {
  if (!cache) return
  try {
    await runWithCacheTenant(tenantId, () =>
      cache.set(key, payload, { ttl: CACHE_TTL_MS, tags: [moduleTag(moduleId)] }),
    )
  } catch {}
}

const deleteCacheKey = async (cache: CacheStrategy | null, key: string, tenantId: string | null) => {
  if (!cache) return
  try {
    await runWithCacheTenant(tenantId, () => cache.delete(key))
  } catch {}
}

const deleteCacheByModule = async (cache: CacheStrategy | null, moduleId: string, tenantIds: Array<string | null>) => {
  if (!cache) return
  const scopes = Array.from(new Set(tenantIds))
  for (const tenantId of scopes) {
    try {
      await runWithCacheTenant(tenantId, () => cache.deleteByTags([moduleTag(moduleId)]))
    } catch {}
  }
}

const advisoryLockKey = (moduleId: string, name: string, tenantId?: string | null) =>
  `module-config:${moduleId}:${name}:${scopeKeyPart(tenantId)}`

const forkIsolatedEm = (em: EntityManager): EntityManager => {
  // Isolate from the request's outer EntityManager identity map and transaction so
  // fresh reads see committed Postgres rows and concurrent writes cannot deadlock
  // against or roll back with an unrelated request transaction.
  if (typeof (em as { fork?: unknown }).fork === 'function') {
    return em.fork({
      clear: true,
      freshEventManager: true,
      useContext: false,
    }) as EntityManager
  }
  return em
}

const isModuleConfigUniqueViolation = (error: unknown): boolean => {
  if (!isUniqueViolation(error)) return false
  const constraint = getUniqueViolationConstraint(error)
  return (
    constraint === null ||
    constraint === MODULE_CONFIGS_SCOPED_UNIQUE_CONSTRAINT ||
    constraint === MODULE_CONFIGS_GLOBAL_UNIQUE_CONSTRAINT
  )
}

const nextMonotonicUpdatedAt = (previous: Date, now: Date): Date =>
  new Date(Math.max(now.getTime(), previous.getTime() + 1))

const normalizeKey = (moduleId: string, name: string) => moduleConfigKeySchema.parse({ moduleId, name })

export type ModuleConfigSource = 'tenant' | 'instance'

export type ConfigScope = {
  tenantId?: string | null
  organizationId?: string | null
}

export type ModuleConfigRecord = {
  moduleId: string
  name: string
  value: unknown
  tenantId: string | null
  organizationId: string | null
  source: ModuleConfigSource
  createdAt: string
  updatedAt: string
}

export type ModuleConfigDefault = {
  moduleId: string
  name: string
  value: unknown
}

export type RestoreDefaultsStrictOptions = {
  force?: boolean
  maxConflictRetries?: number
}

export type ModuleConfigKeyRef = {
  moduleId: string
  name: string
}

export type ModuleConfigTenantMutation = {
  moduleId: string
  name: string
  value: unknown
  /**
   * `'upsert'` (default) creates the tenant row when absent or updates it when present.
   * `'updateIfExists'` updates the tenant row only when it already exists, never inserting
   * a new row (for example, clearing legacy alias keys without creating new legacy rows).
   */
  mode?: 'upsert' | 'updateIfExists'
}

export type UpdateTenantRecordsAtomicInput = {
  tenantId: string
  /**
   * All tenant-scoped `(moduleId, name)` keys participating in the logical configuration set.
   * Loaded inside the transaction to supply authoritative current records and `maxUpdatedAt`.
   */
  keys: readonly ModuleConfigKeyRef[]
  /**
   * Tenant-scoped mutations applied atomically after `beforeWrite` succeeds.
   * When empty, `beforeWrite` still runs and the current records are returned without writes.
   */
  mutations: readonly ModuleConfigTenantMutation[]
  /**
   * Optional PostgreSQL transaction-scoped advisory lock key (`pg_advisory_xact_lock(hashtext(?))`)
   * to serialize concurrent writes for the same tenant aggregate.
   */
  lockKey?: string
  /**
   * Optional guard hook run inside the transaction after acquiring `lockKey` and loading current
   * rows, before any writes occur (for example, command-level optimistic-lock validation).
   */
  beforeWrite?: (current: {
    records: ModuleConfigRecord[]
    maxUpdatedAt: string | null
  }) => void | Promise<void>
  /**
   * Optional translator invoked when `flush()` raises a `module_configs_scoped_unique` violation
   * (SQLSTATE 23505), after the aborted transaction rolls back and the winning rows' `maxUpdatedAt`
   * has been re-read on an isolated EntityManager. Returning a non-nullish error throws it instead
   * of the raw database error.
   */
  onUniqueViolation?: (context: {
    error: unknown
    constraintName: string
    winnerUpdatedAt: string | null
  }) => unknown
}

export type UpdateTenantRecordsAtomicResult = {
  records: ModuleConfigRecord[]
  maxUpdatedAt: string | null
  touchedKeys: ModuleConfigKeyRef[]
}

export type ModuleConfigScopedMutation<TResult = void> =
  | { action: 'write'; value: unknown; result?: TResult }
  | { action: 'noop'; result?: TResult }

export type ModuleConfigScopedMutationResult<TResult = void> = {
  before: ModuleConfigRecord | null
  after: ModuleConfigRecord | null
  result: TResult
}

export type ModuleConfigService = {
  getRecord(moduleId: string, name: string, scope?: ConfigScope): Promise<ModuleConfigRecord | null>
  /**
   * Reads the exact scoped row (`tenantId` or global when omitted/null)
   * directly from Postgres on an isolated EntityManager fork, bypassing cache
   * and never falling back from tenant scope to the global instance row.
   */
  getScopedRecordFresh?(moduleId: string, name: string, scope?: ConfigScope): Promise<ModuleConfigRecord | null>
  /**
   * Batched `getRecord`, one call per name instead of one call to `getRecord`
   * per name: a cold-cache caller reading N names pays at most two SELECTs
   * (tenant scope, then the global fallback) instead of up to 2N. Optional so
   * a `ModuleConfigService` that only implements the original contract (a
   * test double, or an older override) keeps working through the `getRecord`
   * fallback its caller already has.
   */
  getRecords?(
    moduleId: string,
    names: readonly string[],
    scope?: ConfigScope,
  ): Promise<Record<string, ModuleConfigRecord | null>>
  /**
   * Reads exact tenant-scoped records (never falling back to global/instance rows)
   * across one or more `(moduleId, name)` keys directly from an isolated EntityManager
   * fork so callers get an authoritative, uncached view of tenant overrides.
   * Optional for backward compatibility with minimal test doubles and custom overrides.
   */
  getTenantRecords?(
    tenantId: string,
    keys: readonly ModuleConfigKeyRef[],
    options?: { em?: EntityManager },
  ): Promise<ModuleConfigRecord[]>
  getValue<T = unknown>(
    moduleId: string,
    name: string,
    options?: { defaultValue?: T | null; scope?: ConfigScope },
  ): Promise<T | null>
  setValue(moduleId: string, name: string, value: unknown, scope?: ConfigScope): Promise<ModuleConfigRecord | null>
  /**
   * Atomically reads, validates, and writes a single scoped config row inside
   * one isolated transaction serialized by a per-key transaction-scoped
   * advisory lock (`pg_advisory_xact_lock`) and `FOR UPDATE` row lock.
   *
   * If `mutator` throws (for example a 409 optimistic-lock conflict), the
   * transaction rolls back and the error propagates without touching the cache.
   * On a unique-constraint collision from an external writer that did not hold
   * the advisory lock, retries once so `mutator` runs against the committed row.
   */
  mutateScopedRecord?<TResult = void>(
    moduleId: string,
    name: string,
    scope: ConfigScope | undefined,
    mutator: (
      current: ModuleConfigRecord | null,
    ) => Promise<ModuleConfigScopedMutation<TResult>> | ModuleConfigScopedMutation<TResult>,
  ): Promise<ModuleConfigScopedMutationResult<TResult>>
  setTenantValues?(moduleId: string, values: Readonly<Record<string, unknown>>, tenantId: string): Promise<void>
  /**
   * Atomically reads, validates (`beforeWrite`), and applies tenant-scoped mutations across
   * one or more `(moduleId, name)` keys in a single isolated transaction, advancing `updatedAt`
   * monotonically and invalidating touched tenant cache entries only after commit.
   * Optional for backward compatibility with minimal test doubles and custom overrides.
   */
  updateTenantRecordsAtomic?(
    input: UpdateTenantRecordsAtomicInput,
  ): Promise<UpdateTenantRecordsAtomicResult>
  restoreDefaults(defaults: ModuleConfigDefault[], options?: { force?: boolean }): Promise<void>
  restoreDefaultsStrict?(
    defaults: readonly ModuleConfigDefault[],
    options?: RestoreDefaultsStrictOptions,
  ): Promise<ModuleConfigRecord[]>
  invalidate(moduleId: string, name?: string, scope?: ConfigScope): Promise<void>
}

function prepareStrictDefaults(
  defaults: readonly ModuleConfigDefault[],
): Array<{ moduleId: string; name: string; value: unknown }> {
  if (!Array.isArray(defaults)) {
    throw new Error('[configs] Invalid instance config defaults catalog: expected an array.')
  }
  const seen = new Set<string>()
  const validated: Array<{ moduleId: string; name: string; value: unknown }> = []
  for (let index = 0; index < defaults.length; index += 1) {
    const entry = defaults[index]
    const parsedKey = moduleConfigKeySchema.safeParse({
      moduleId: entry?.moduleId,
      name: entry?.name,
    })
    if (!parsedKey.success) {
      throw new Error(
        `[configs] Invalid instance config default key at index ${index}: ${parsedKey.error.issues[0]?.message ?? 'invalid key'}.`,
      )
    }
    const { moduleId, name } = parsedKey.data
    const keyLabel = `${moduleId}.${name}`
    const dedupeKey = JSON.stringify([moduleId, name])
    if (seen.has(dedupeKey)) {
      throw new Error(`[configs] Duplicate instance config default key "${keyLabel}".`)
    }
    seen.add(dedupeKey)
    const value = validateAndCloneFiniteJsonValue(entry.value, moduleId, keyLabel)
    validated.push({ moduleId, name, value })
  }
  validated.sort(compareConfigKeys)
  return validated
}

/**
 * Strictly restores instance-scoped module configuration defaults in a single
 * transaction on a fresh EntityManager.
 *
 * - An empty catalog is a successful no-op.
 * - All keys and finite JSON values are validated before any DB writes occur.
 * - Missing EntityManager, lookup, persistence, flush, or commit errors propagate
 *   with transaction rollback and zero cache writes.
 * - Concurrent unique-index conflicts (SQLSTATE 23505) retry with a fresh EM fork.
 * - Cache entries are published only after the transaction commits.
 */
export async function restoreInstanceDefaultsStrict(
  container: AppContainer,
  defaults: readonly ModuleConfigDefault[],
  options?: RestoreDefaultsStrictOptions,
): Promise<ModuleConfigRecord[]> {
  const validated = prepareStrictDefaults(defaults)
  if (validated.length === 0) return []

  const em = resolveEm(container)
  if (!em) {
    throw new Error(
      '[configs] Cannot restore instance defaults: EntityManager is not registered in the container.',
    )
  }

  const force = options?.force ?? true
  const maxAttempts = Number.isFinite(options?.maxConflictRetries)
    ? Math.max(1, Math.trunc(options!.maxConflictRetries!))
    : 3
  let committedRecords: ModuleConfigRecord[] | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const freshEm =
      typeof (em as { fork?: unknown }).fork === 'function'
        ? (em.fork({
            clear: true,
            freshEventManager: true,
            useContext: false,
          }) as EntityManager)
        : em

    if (typeof (freshEm as { transactional?: unknown }).transactional !== 'function') {
      throw new Error(
        '[configs] Cannot restore instance defaults: EntityManager does not support transactions.',
      )
    }

    try {
      committedRecords = await freshEm.transactional(async (txEm) => {
        const repo = txEm.getRepository(ModuleConfig)
        const touched: ModuleConfig[] = []
        for (const entry of validated) {
          const existing = await repo.findOne({
            moduleId: entry.moduleId,
            name: entry.name,
            tenantId: null,
          })
          const now = new Date()
          if (!existing) {
            const created = repo.create({
              moduleId: entry.moduleId,
              name: entry.name,
              valueJson: entry.value,
              tenantId: null,
              organizationId: null,
              createdAt: now,
              updatedAt: now,
            })
            txEm.persist(created)
            touched.push(created)
          } else if (force) {
            existing.valueJson = entry.value
            existing.updatedAt = now
            txEm.persist(existing)
            touched.push(existing)
          }
        }
        if (touched.length > 0) {
          await txEm.flush()
        }
        return touched.map((entity) => toRecord(entity, 'instance'))
      })
      break
    } catch (error) {
      if (isUniqueViolation(error) && attempt < maxAttempts) {
        continue
      }
      throw error
    }
  }

  const records = committedRecords ?? []
  const cache = resolveCache(container)
  for (const record of records) {
    await writeCache(
      cache,
      cacheKey(record.moduleId, record.name, null),
      { found: true, record },
      record.moduleId,
      null,
    )
  }
  return records
}

const pairKey = (moduleId: string, name: string) => `${moduleId}\0${name}`

function normalizeTenantId(tenantId: string): string {
  const trimmed = typeof tenantId === 'string' ? tenantId.trim() : ''
  if (!trimmed) {
    throw new Error('[configs] A non-empty tenantId is required.')
  }
  return trimmed
}

function normalizeKeyRefs(keys: readonly ModuleConfigKeyRef[]): ModuleConfigKeyRef[] {
  const deduped = new Map<string, ModuleConfigKeyRef>()
  for (const entry of keys) {
    const normalized = normalizeKey(entry.moduleId, entry.name)
    deduped.set(pairKey(normalized.moduleId, normalized.name), normalized)
  }
  return Array.from(deduped.values())
}

async function loadTenantEntitiesForKeys(
  targetEm: EntityManager,
  tenantId: string,
  keys: readonly ModuleConfigKeyRef[],
): Promise<ModuleConfig[]> {
  if (keys.length === 0) return []
  const allowedPairs = new Set<string>()
  const moduleIds = new Set<string>()
  const names = new Set<string>()
  for (const key of keys) {
    moduleIds.add(key.moduleId)
    names.add(key.name)
    allowedPairs.add(pairKey(key.moduleId, key.name))
  }
  const rows = await targetEm.getRepository(ModuleConfig).find(
    {
      tenantId,
      moduleId: { $in: Array.from(moduleIds) },
      name: { $in: Array.from(names) },
    },
    { refresh: true },
  )
  return rows.filter((row) => allowedPairs.has(pairKey(row.moduleId, row.name)))
}

function computeMaxUpdatedAtMs(rows: readonly ModuleConfig[]): number {
  let maxUpdatedAtMs = 0
  for (const row of rows) {
    if (row.updatedAt instanceof Date && Number.isFinite(row.updatedAt.getTime())) {
      const ms = row.updatedAt.getTime()
      if (ms > maxUpdatedAtMs) {
        maxUpdatedAtMs = ms
      }
    }
  }
  return maxUpdatedAtMs
}

function formatMaxUpdatedAt(maxUpdatedAtMs: number): string | null {
  return maxUpdatedAtMs > 0 ? new Date(maxUpdatedAtMs).toISOString() : null
}

async function readTenantMaxUpdatedAt(
  em: EntityManager,
  tenantId: string,
  keys: readonly ModuleConfigKeyRef[],
): Promise<string | null> {
  try {
    const rows = await loadTenantEntitiesForKeys(forkIsolatedEm(em), tenantId, keys)
    return formatMaxUpdatedAt(computeMaxUpdatedAtMs(rows))
  } catch (error) {
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'configs',
        code: 'configs.tenant_records_winner_lookup_failed',
      })
    } catch {}
    logger.warn('Failed to read winning tenant module_configs version after unique violation', { err: error })
    return null
  }
}

export function createModuleConfigService(container: AppContainer): ModuleConfigService {
  const loadRow = async (
    cache: CacheStrategy | null,
    moduleId: string,
    name: string,
    tenantId: string | null,
  ): Promise<ModuleConfigRecord | null> => {
    const key = cacheKey(moduleId, name, tenantId)
    const cached = await readCache(cache, key, tenantId)
    if (cached) {
      if (!cached.found) return null
      if (cached.record) return cached.record
    }
    const em = resolveEm(container)
    if (!em) return null
    const entity = await em.getRepository(ModuleConfig).findOne({ moduleId, name, tenantId }, { refresh: true })
    if (!entity) {
      await writeCache(cache, key, { found: false }, moduleId, tenantId)
      return null
    }
    const record = toRecord(entity, tenantId ? 'tenant' : 'instance')
    await writeCache(cache, key, { found: true, record }, moduleId, tenantId)
    return record
  }

  const getRecord = async (rawModuleId: string, rawName: string, scope?: ConfigScope): Promise<ModuleConfigRecord | null> => {
    const { moduleId, name } = normalizeKey(rawModuleId, rawName)
    const tenantId = scope?.tenantId ?? null
    const cache = resolveCache(container)
    if (tenantId) {
      const scoped = await loadRow(cache, moduleId, name, tenantId)
      if (scoped) return scoped
    }
    return loadRow(cache, moduleId, name, null)
  }

  const loadRows = async (
    cache: CacheStrategy | null,
    moduleId: string,
    names: string[],
    tenantId: string | null,
  ): Promise<Map<string, ModuleConfigRecord | null>> => {
    const resolved = new Map<string, ModuleConfigRecord | null>()
    const missing: string[] = []
    for (const name of names) {
      const key = cacheKey(moduleId, name, tenantId)
      const cached = await readCache(cache, key, tenantId)
      if (cached) resolved.set(name, cached.found ? cached.record ?? null : null)
      else missing.push(name)
    }
    if (missing.length === 0) return resolved

    const em = resolveEm(container)
    if (!em) {
      for (const name of missing) resolved.set(name, null)
      return resolved
    }
    const rows = await em.getRepository(ModuleConfig).find({ moduleId, name: { $in: missing }, tenantId })
    const byName = new Map(rows.map((row) => [row.name, row]))
    for (const name of missing) {
      const key = cacheKey(moduleId, name, tenantId)
      const entity = byName.get(name)
      if (!entity) {
        await writeCache(cache, key, { found: false }, moduleId, tenantId)
        resolved.set(name, null)
      } else {
        const record = toRecord(entity, tenantId ? 'tenant' : 'instance')
        await writeCache(cache, key, { found: true, record }, moduleId, tenantId)
        resolved.set(name, record)
      }
    }
    return resolved
  }

  const getRecords = async (
    rawModuleId: string,
    rawNames: readonly string[],
    scope?: ConfigScope,
  ): Promise<Record<string, ModuleConfigRecord | null>> => {
    if (rawNames.length === 0) return {}
    const normalized = rawNames.map((rawName) => ({ rawName, ...normalizeKey(rawModuleId, rawName) }))
    const moduleId = normalized[0].moduleId
    const names = normalized.map((entry) => entry.name)
    const tenantId = scope?.tenantId ?? null
    const cache = resolveCache(container)

    const byName: Record<string, ModuleConfigRecord | null> = {}
    let pending = names
    if (tenantId) {
      const tenantRows = await loadRows(cache, moduleId, names, tenantId)
      pending = []
      for (const name of names) {
        const row = tenantRows.get(name)
        if (row) byName[name] = row
        else pending.push(name)
      }
    }
    if (pending.length > 0) {
      const instanceRows = await loadRows(cache, moduleId, pending, null)
      for (const name of pending) byName[name] = instanceRows.get(name) ?? null
    }

    const output: Record<string, ModuleConfigRecord | null> = {}
    for (const entry of normalized) output[entry.rawName] = byName[entry.name] ?? null
    return output
  }

  const getValue = async <T>(
    rawModuleId: string,
    rawName: string,
    options?: { defaultValue?: T | null; scope?: ConfigScope },
  ): Promise<T | null> => {
    const record = await getRecord(rawModuleId, rawName, options?.scope)
    if (!record) return options?.defaultValue ?? null
    const value = record.value as T | null | undefined
    if (value === undefined || value === null) return options?.defaultValue ?? null
    return value
  }

  const setValue = async (
    rawModuleId: string,
    rawName: string,
    value: unknown,
    scope?: ConfigScope,
  ): Promise<ModuleConfigRecord | null> => {
    const em = resolveEm(container)
    if (!em) return null
    const { moduleId, name } = normalizeKey(rawModuleId, rawName)
    const tenantId = scope?.tenantId ?? null
    const organizationId = scope?.organizationId ?? null
    const repo = em.getRepository(ModuleConfig)
    const now = new Date()
    let entity = await repo.findOne({ moduleId, name, tenantId })
    if (!entity) {
      entity = repo.create({
        moduleId,
        name,
        valueJson: value ?? null,
        tenantId,
        organizationId,
        createdAt: now,
        updatedAt: now,
      })
      em.persist(entity)
    } else {
      entity.valueJson = value ?? null
      entity.organizationId = organizationId
      entity.updatedAt = new Date(Math.max(now.getTime(), entity.updatedAt.getTime() + 1))
    }
    await em.flush()
    const record = toRecord(entity, tenantId ? 'tenant' : 'instance')
    const cache = resolveCache(container)
    await writeCache(cache, cacheKey(moduleId, name, tenantId), { found: true, record }, moduleId, tenantId)
    return record
  }

  /**
   * Detached from the request's own transaction/connection (`useContext: false`,
   * `disableContextResolution: true`): the batch upsert commits on its own connection
   * instead of sharing one with whatever else the request's `em` is mid-transaction on,
   * so it cannot deadlock against that connection and is not rolled back with it.
   */
  const setTenantValues = async (
    rawModuleId: string,
    values: Readonly<Record<string, unknown>>,
    tenantId: string,
  ): Promise<void> => {
    const em = resolveEm(container)
    if (!em) throw new Error('[internal] Module config persistence is unavailable')
    const now = new Date()
    const entries = Object.entries(values)
      .map(([rawName, value]) => {
        const { moduleId, name } = normalizeKey(rawModuleId, rawName)
        return { moduleId, name, tenantId, organizationId: null, valueJson: value ?? null, createdAt: now, updatedAt: now }
      })
      .sort((left, right) => left.name.localeCompare(right.name, 'en'))
    if (entries.length === 0) return

    await em.fork({ useContext: false, disableContextResolution: true })
      .createQueryBuilder(ModuleConfig)
      .insert(entries)
      .onConflict(raw('("module_id", "name", "tenant_id") where "tenant_id" is not null'))
      .merge(['valueJson', 'organizationId', 'updatedAt'])
      .execute('run')

    const cache = resolveCache(container)
    await Promise.all(entries.map(({ moduleId, name }) => deleteCacheKey(cache, cacheKey(moduleId, name, tenantId), tenantId)))
  }

  const restoreDefaults = async (defaults: ModuleConfigDefault[], options?: { force?: boolean }) => {
    if (!Array.isArray(defaults) || defaults.length === 0) return
    const em = resolveEm(container)
    if (!em) return
    const repo = em.getRepository(ModuleConfig)
    const cache = resolveCache(container)
    let dirty = false
    const touched: ModuleConfig[] = []
    for (const entry of defaults) {
      let entity: ModuleConfig | null = null
      try {
        const { moduleId, name } = normalizeKey(entry.moduleId, entry.name)
        entity = await repo.findOne({ moduleId, name, tenantId: null })
        if (!entity) {
          entity = repo.create({
            moduleId,
            name,
            valueJson: entry.value ?? null,
            tenantId: null,
            organizationId: null,
          })
          em.persist(entity)
          dirty = true
          touched.push(entity)
        } else if (options?.force) {
          entity.valueJson = entry.value ?? null
          entity.updatedAt = new Date()
          dirty = true
          touched.push(entity)
        }
      } catch {}
    }
    if (!dirty) return
    await em.flush()
    for (const entity of touched) {
      const record = toRecord(entity, 'instance')
      await writeCache(cache, cacheKey(entity.moduleId, entity.name, null), { found: true, record }, entity.moduleId, null)
    }
  }

  const invalidate = async (rawModuleId: string, rawName?: string, scope?: ConfigScope) => {
    const cache = resolveCache(container)
    if (!cache) return
    const tenantId = scope?.tenantId ?? null
    if (rawName) {
      const { moduleId, name } = normalizeKey(rawModuleId, rawName)
      if (tenantId) await deleteCacheKey(cache, cacheKey(moduleId, name, tenantId), tenantId)
      await deleteCacheKey(cache, cacheKey(moduleId, name, null), null)
      return
    }
    const moduleId = moduleConfigKeySchema.shape.moduleId.parse(rawModuleId)
    await deleteCacheByModule(cache, moduleId, [tenantId, getCurrentCacheTenant(), null])
  }

  const getScopedRecordFresh = async (
    rawModuleId: string,
    rawName: string,
    scope?: ConfigScope,
  ): Promise<ModuleConfigRecord | null> => {
    const em = resolveEm(container)
    if (!em) {
      throw new CrudHttpError(503, { error: '[internal] module configuration store is unavailable' })
    }
    const { moduleId, name } = normalizeKey(rawModuleId, rawName)
    const tenantId = scope?.tenantId ?? null
    const freshEm = forkIsolatedEm(em)
    const entity = await freshEm.findOne(ModuleConfig, { moduleId, name, tenantId }, { refresh: true })
    if (!entity) return null
    return toRecord(entity, tenantId ? 'tenant' : 'instance')
  }

  const mutateScopedRecord = async <TResult = void>(
    rawModuleId: string,
    rawName: string,
    scope: ConfigScope | undefined,
    mutator: (
      current: ModuleConfigRecord | null,
    ) => Promise<ModuleConfigScopedMutation<TResult>> | ModuleConfigScopedMutation<TResult>,
  ): Promise<ModuleConfigScopedMutationResult<TResult>> => {
    const em = resolveEm(container)
    if (!em || typeof em.transactional !== 'function') {
      throw new CrudHttpError(503, { error: '[internal] module configuration store is unavailable' })
    }
    const { moduleId, name } = normalizeKey(rawModuleId, rawName)
    const tenantId = scope?.tenantId ?? null
    const organizationId = scope?.organizationId ?? null
    const source: ModuleConfigSource = tenantId ? 'tenant' : 'instance'

    const runAttempt = async (): Promise<{
      wrote: boolean
      outcome: ModuleConfigScopedMutationResult<TResult>
    }> => {
      const freshEm = forkIsolatedEm(em)
      return freshEm.transactional(async (tx) => {
        await tx.execute(ADVISORY_LOCK_SQL, [advisoryLockKey(moduleId, name, tenantId)])
        const existing = await tx.findOne(
          ModuleConfig,
          { moduleId, name, tenantId },
          { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE },
        )
        const before = existing ? toRecord(existing, source) : null
        const decision = await mutator(before)
        if (decision.action === 'noop') {
          return {
            wrote: false,
            outcome: { before, after: before, result: decision.result as TResult },
          }
        }

        const now = new Date()
        let saved: ModuleConfig
        if (existing) {
          existing.valueJson = decision.value ?? null
          existing.organizationId = organizationId
          existing.updatedAt = nextMonotonicUpdatedAt(existing.updatedAt, now)
          saved = existing
        } else {
          saved = tx.create(ModuleConfig, {
            moduleId,
            name,
            valueJson: decision.value ?? null,
            tenantId,
            organizationId,
            createdAt: now,
            updatedAt: now,
          })
          tx.persist(saved)
        }
        await tx.flush()
        return {
          wrote: true,
          outcome: { before, after: toRecord(saved, source), result: decision.result as TResult },
        }
      })
    }

    let committed: { wrote: boolean; outcome: ModuleConfigScopedMutationResult<TResult> }
    try {
      committed = await runAttempt()
    } catch (error) {
      if (!isModuleConfigUniqueViolation(error)) throw error
      committed = await runAttempt()
    }

    if (committed.wrote) {
      const cache = resolveCache(container)
      await deleteCacheKey(cache, cacheKey(moduleId, name, tenantId), tenantId)
    }
    return committed.outcome
  }

  const restoreDefaultsStrict = async (
    defaults: readonly ModuleConfigDefault[],
    options?: RestoreDefaultsStrictOptions,
  ): Promise<ModuleConfigRecord[]> => restoreInstanceDefaultsStrict(container, defaults, options)

  const getTenantRecords = async (
    rawTenantId: string,
    keys: readonly ModuleConfigKeyRef[],
    options?: { em?: EntityManager },
  ): Promise<ModuleConfigRecord[]> => {
    const tenantId = normalizeTenantId(rawTenantId)
    const normalizedKeys = normalizeKeyRefs(keys)
    if (normalizedKeys.length === 0) return []
    const targetEm = options?.em ?? (() => {
      const em = resolveEm(container)
      return em ? forkIsolatedEm(em) : null
    })()
    if (!targetEm) return []
    const rows = await loadTenantEntitiesForKeys(targetEm, tenantId, normalizedKeys)
    return rows.map((row) => toRecord(row, 'tenant'))
  }

  const updateTenantRecordsAtomic = async (
    input: UpdateTenantRecordsAtomicInput,
  ): Promise<UpdateTenantRecordsAtomicResult> => {
    const tenantId = normalizeTenantId(input.tenantId)
    const normalizedMutations = input.mutations.map((mutation) => {
      const { moduleId, name } = normalizeKey(mutation.moduleId, mutation.name)
      return {
        moduleId,
        name,
        value: mutation.value ?? null,
        mode: mutation.mode ?? 'upsert',
      }
    })
    const lookupKeys = normalizeKeyRefs([
      ...input.keys,
      ...normalizedMutations.map(({ moduleId, name }) => ({ moduleId, name })),
    ])

    const em = resolveEm(container)
    if (!em) {
      throw new Error('[configs] Cannot update tenant config records: EntityManager is not registered in the container.')
    }
    const isolatedEm = forkIsolatedEm(em)
    if (typeof (isolatedEm as { transactional?: unknown }).transactional !== 'function') {
      throw new Error('[configs] Cannot update tenant config records: EntityManager does not support transactions.')
    }

    let committed: UpdateTenantRecordsAtomicResult
    try {
      committed = await isolatedEm.transactional(async (txEm) => {
        if (input.lockKey && typeof (txEm as { execute?: unknown }).execute === 'function') {
          await txEm.execute('select pg_advisory_xact_lock(hashtext(?))', [input.lockKey])
        }

        const existingRows = await loadTenantEntitiesForKeys(txEm, tenantId, lookupKeys)
        const currentMaxUpdatedAtMs = computeMaxUpdatedAtMs(existingRows)
        const currentRecords = existingRows.map((row) => toRecord(row, 'tenant'))
        const currentMaxUpdatedAt = formatMaxUpdatedAt(currentMaxUpdatedAtMs)

        if (input.beforeWrite) {
          await input.beforeWrite({
            records: currentRecords,
            maxUpdatedAt: currentMaxUpdatedAt,
          })
        }

        if (normalizedMutations.length === 0) {
          return {
            records: currentRecords,
            maxUpdatedAt: currentMaxUpdatedAt,
            touchedKeys: [],
          }
        }

        const nextTimestamp = new Date(Math.max(Date.now(), currentMaxUpdatedAtMs + 1))
        const repo = txEm.getRepository(ModuleConfig)
        const nextRows = new Map<string, ModuleConfig>()
        for (const row of existingRows) {
          nextRows.set(pairKey(row.moduleId, row.name), row)
        }

        const touchedMap = new Map<string, ModuleConfigKeyRef>()
        for (const mutation of normalizedMutations) {
          const key = pairKey(mutation.moduleId, mutation.name)
          const existing = nextRows.get(key)
          if (!existing) {
            if (mutation.mode === 'updateIfExists') {
              continue
            }
            const created = repo.create({
              moduleId: mutation.moduleId,
              name: mutation.name,
              valueJson: mutation.value,
              tenantId,
              organizationId: null,
              createdAt: nextTimestamp,
              updatedAt: nextTimestamp,
            })
            txEm.persist(created)
            nextRows.set(key, created)
          } else {
            existing.valueJson = mutation.value
            existing.organizationId = null
            existing.updatedAt = nextTimestamp
            txEm.persist(existing)
          }
          touchedMap.set(key, { moduleId: mutation.moduleId, name: mutation.name })
        }

        const touchedKeys = Array.from(touchedMap.values())
        if (touchedKeys.length > 0) {
          await txEm.flush()
        }

        const finalEntities = Array.from(nextRows.values())
        return {
          records: finalEntities.map((row) => toRecord(row, 'tenant')),
          maxUpdatedAt: formatMaxUpdatedAt(computeMaxUpdatedAtMs(finalEntities)),
          touchedKeys,
        }
      })
    } catch (error) {
      if (
        input.onUniqueViolation
        && getUniqueViolationConstraint(error) === MODULE_CONFIGS_SCOPED_UNIQUE_CONSTRAINT
      ) {
        const winnerUpdatedAt = await readTenantMaxUpdatedAt(em, tenantId, lookupKeys)
        const mapped = await input.onUniqueViolation({
          error,
          constraintName: MODULE_CONFIGS_SCOPED_UNIQUE_CONSTRAINT,
          winnerUpdatedAt,
        })
        if (mapped != null) {
          throw mapped
        }
      }
      throw error
    }

    if (committed.touchedKeys.length > 0) {
      const cache = resolveCache(container)
      await Promise.all(
        committed.touchedKeys.map(({ moduleId, name }) =>
          deleteCacheKey(cache, cacheKey(moduleId, name, tenantId), tenantId),
        ),
      )
    }

    return committed
  }

  return {
    getRecord,
    getScopedRecordFresh,
    getRecords,
    getTenantRecords,
    getValue,
    setValue,
    mutateScopedRecord,
    setTenantValues,
    updateTenantRecordsAtomic,
    restoreDefaults,
    restoreDefaultsStrict,
    invalidate,
  }
}
