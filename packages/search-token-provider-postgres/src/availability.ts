import { sql, type QueryExecutorProvider } from 'kysely'
import type {
  SearchTokenAvailability,
  SearchTokenAvailabilityDeps,
  SearchTokenDbExecutor,
  SearchTokenHostCallbacks,
  SearchTokenOrganizationScope,
  SearchTokenPresenceInput,
  SearchTokenProbeDb,
  SearchTokenProbeExecutor,
  SearchTokenProbeQueryBuilder,
  SearchTokenStorageMode,
} from './types'

const PRESENCE_CACHE_DEFAULT_TTL_MS = 30_000
const PRESENCE_CACHE_MAX_ENTRIES = 10_000
const SEARCH_TOKEN_PRESENCE_CACHE_KEY = Symbol.for('@open-mercato/shared/search-token-presence-cache')
const SEARCH_TOKEN_PROBE_STATEMENT_TIMEOUT = '1000ms'

type GlobalSearchTokenPresenceState = {
  presenceCache: Map<string, { value: boolean; expiresAt: number }>
  presentTables: Set<string>
}

function getGlobalPresenceState(): GlobalSearchTokenPresenceState {
  const g = globalThis as Record<symbol, unknown>
  let state = g[SEARCH_TOKEN_PRESENCE_CACHE_KEY] as GlobalSearchTokenPresenceState | undefined
  if (!state) {
    state = {
      presenceCache: new Map<string, { value: boolean; expiresAt: number }>(),
      presentTables: new Set<string>(),
    }
    g[SEARCH_TOKEN_PRESENCE_CACHE_KEY] = state
  }
  return state
}

export function clearPresenceCache(): void {
  const { presenceCache, presentTables } = getGlobalPresenceState()
  presenceCache.clear()
  presentTables.clear()
}

function orgScopeKey(scope: SearchTokenOrganizationScope | null | undefined): string {
  if (!scope) return 'none'
  return `${scope.includeNull ? '1' : '0'}:${[...scope.ids].sort((left, right) => left.localeCompare(right)).join(',')}`
}

function storePresence(key: string, value: boolean, ttlMs: number): void {
  const { presenceCache } = getGlobalPresenceState()
  if (presenceCache.size >= PRESENCE_CACHE_MAX_ENTRIES) {
    const now = Date.now()
    for (const [entryKey, entry] of presenceCache) {
      if (entry.expiresAt <= now) presenceCache.delete(entryKey)
    }
    if (presenceCache.size >= PRESENCE_CACHE_MAX_ENTRIES) presenceCache.clear()
  }
  presenceCache.set(key, { value, expiresAt: Date.now() + ttlMs })
}

const callerTransactionProbes = new WeakMap<object, Promise<unknown>>()

type PlannerControlledProbeDb = SearchTokenProbeDb & QueryExecutorProvider & {
  isTransaction: boolean
  transaction: () => { execute: <T>(callback: (trx: PlannerControlledProbeDb) => Promise<T>) => Promise<T> }
}

function supportsPlannerSettings(db: SearchTokenProbeDb): db is PlannerControlledProbeDb {
  const candidate = db as Partial<PlannerControlledProbeDb>
  return typeof candidate.getExecutor === 'function'
    && typeof candidate.isTransaction === 'boolean'
    && typeof candidate.transaction === 'function'
}

async function probeInCallerTransaction<T>(
  db: PlannerControlledProbeDb,
  probe: (target: SearchTokenProbeDb) => Promise<T>,
): Promise<T> {
  const { rows } = await sql<{ previous: string }>`select current_setting('enable_seqscan') as previous`.execute(db)
  const previous = rows[0]?.previous ?? 'on'
  await sql`select set_config('enable_seqscan', 'off', true)`.execute(db)
  const restore = () => sql`select set_config('enable_seqscan', ${previous}, true)`.execute(db)
  const result = await probe(db).catch(async (error: unknown) => {
    await restore().catch(() => undefined)
    throw error
  })
  await restore()
  return result
}

async function withSequentialScansDisabled<T>(
  db: SearchTokenProbeDb,
  probe: (target: SearchTokenProbeDb) => Promise<T>,
): Promise<T> {
  if (!supportsPlannerSettings(db)) return probe(db)
  if (!db.isTransaction) {
    return db.transaction().execute(async (trx) => {
      await sql`select set_config('enable_seqscan', 'off', true), set_config('statement_timeout', ${SEARCH_TOKEN_PROBE_STATEMENT_TIMEOUT}, true)`.execute(trx)
      return probe(trx)
    })
  }
  const runProbe = () => probeInCallerTransaction(db, probe)
  const queued = (callerTransactionProbes.get(db) ?? Promise.resolve()).then(runProbe, runProbe)
  callerTransactionProbes.set(db, queued)
  return queued
}

function defaultApplyOrganizationScope(
  query: SearchTokenProbeQueryBuilder,
  column: string,
  scope: SearchTokenOrganizationScope,
): SearchTokenProbeQueryBuilder {
  const ids = scope.ids
  if (ids.length > 0 && scope.includeNull) {
    return query.where(sql<boolean>`(${sql.ref(column)} in (${sql.join(ids)}) or ${sql.ref(column)} is null)`)
  }
  if (ids.length > 0) {
    return query.where(column, 'in', ids)
  }
  if (scope.includeNull) {
    return query.where(column, 'is', null)
  }
  return query.where(sql<boolean>`false`)
}

export function createPostgresAvailabilityService(
  host: SearchTokenHostCallbacks,
  deps: {
    withStorageModeRetry: <T>(
      db: SearchTokenProbeExecutor,
      operation: (mode: SearchTokenStorageMode) => Promise<T>,
    ) => Promise<T>
    lookupEntityTypeId: (
      db: SearchTokenDbExecutor,
      entityType: string,
      options?: { bypassNegativeCache?: boolean },
    ) => Promise<number | null>
  },
) {
  const resolvePresenceCacheTtlMs = (): number => {
    const ttl = host.resolvePresenceCacheTtlMs?.()
    if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl >= 0) return Math.floor(ttl)
    return PRESENCE_CACHE_DEFAULT_TTL_MS
  }

  const probeTableExists = async (
    db: SearchTokenProbeDb,
    table: string,
    useProcessCache: boolean,
  ): Promise<boolean> => {
    if (useProcessCache && getGlobalPresenceState().presentTables.has(table)) {
      return true
    }
    const row = await db
      .selectFrom('information_schema.tables')
      .select(sql<number>`1`.as('one'))
      .where(sql<boolean>`table_schema = current_schema()`)
      .where('table_name', '=', table)
      .limit(1)
      .executeTakeFirst()
    if (row && useProcessCache) {
      getGlobalPresenceState().presentTables.add(table)
    }
    return !!row
  }

  const tableExists = async (db: SearchTokenDbExecutor): Promise<boolean> => {
    return probeTableExists(db as unknown as SearchTokenProbeDb, 'search_tokens', false)
  }

  const probeTokens = async (
    getDb: () => SearchTokenProbeDb,
    applyOrganizationScope: (
      query: SearchTokenProbeQueryBuilder,
      column: string,
      scope: SearchTokenOrganizationScope,
    ) => SearchTokenProbeQueryBuilder,
    entity: string,
    tenantId: string | null,
    orgScope?: SearchTokenOrganizationScope | null,
  ): Promise<boolean> => deps.withStorageModeRetry(getDb() as unknown as SearchTokenProbeExecutor, async (mode) => {
    let entityTypeValue: string | number = entity
    if (mode === 'compact_v2') {
      const entityTypeId = await deps.lookupEntityTypeId(
        getDb() as unknown as SearchTokenDbExecutor,
        entity,
      )
      if (entityTypeId === null) return false
      entityTypeValue = entityTypeId
    }
    return withSequentialScansDisabled(getDb(), async (db) => {
      let query = db
        .selectFrom('search_tokens')
        .select(sql<number>`1`.as('one'))
      query = mode === 'compact_v2'
        ? query.where(sql<boolean>`entity_type = ${entityTypeValue}::smallint`)
        : query.where('entity_type', '=', entityTypeValue)
      query = tenantId == null
        ? query.where('tenant_id', 'is', null)
        : query.where('tenant_id', '=', tenantId)
      if (orgScope) {
        query = applyOrganizationScope(query, 'search_tokens.organization_id', orgScope)
      }
      const row = await query.limit(1).executeTakeFirst()
      return !!row
    })
  })

  const createAvailability = (availabilityDeps: SearchTokenAvailabilityDeps): SearchTokenAvailability => {
    const tablePresence = new Map<string, Promise<boolean>>()
    const tokenPresence = new Map<string, Promise<boolean>>()

    const cachedTableExists = (table: string): Promise<boolean> => {
      const { presentTables } = getGlobalPresenceState()
      if (presentTables.has(table)) return Promise.resolve(true)
      const cached = tablePresence.get(table)
      if (cached) return cached
      const probe = probeTableExists(availabilityDeps.getDb(), table, true)
      tablePresence.set(table, probe)
      probe.catch(() => tablePresence.delete(table))
      return probe
    }

    const hasTokens = (
      entity: string,
      tenantId: string | null,
      orgScope?: SearchTokenOrganizationScope | null,
    ): Promise<boolean> => {
      const key = `${entity}|${tenantId ?? '__null__'}|${orgScopeKey(orgScope)}`
      const ttlMs = resolvePresenceCacheTtlMs()
      if (ttlMs > 0) {
        const entry = getGlobalPresenceState().presenceCache.get(key)
        if (entry && entry.expiresAt > Date.now()) return Promise.resolve(entry.value)
      }
      const cached = tokenPresence.get(key)
      if (cached) return cached
      const probe = (async () => {
        try {
          const value = await probeTokens(
            availabilityDeps.getDb,
            availabilityDeps.applyOrganizationScope,
            entity,
            tenantId,
            orgScope,
          )
          if (ttlMs > 0) storePresence(key, value, ttlMs)
          return value
        } catch (err) {
          availabilityDeps.logDebug('search:has-tokens-error', {
            entity,
            tenantId,
            organizationScope: orgScope,
            error: err instanceof Error ? err.message : String(err),
          })
          if ((availabilityDeps.getDb() as { isTransaction?: boolean }).isTransaction === true) {
            throw err
          }
          return false
        }
      })()
      tokenPresence.set(key, probe)
      probe.catch(() => tokenPresence.delete(key))
      return probe
    }

    return {
      staticEnabled: async () => availabilityDeps.getConfig().enabled && await cachedTableExists('search_tokens'),
      hasTokens,
      anySourceHasTokens: async (sources, tenantId, orgScope) => {
        for (const source of sources) {
          const ok = await hasTokens(source.entity, tenantId, orgScope)
          availabilityDeps.logDebug('search:source-has-tokens', {
            entity: source.entity,
            recordIdColumn: source.recordIdColumn,
            tenantId,
            organizationScope: orgScope,
            hasTokens: ok,
          })
          if (ok) return true
        }
        return false
      },
    }
  }

  const hasTokensDirect = async (
    db: SearchTokenDbExecutor,
    input: SearchTokenPresenceInput,
  ): Promise<boolean> => {
    const availability = createAvailability({
      getDb: () => db as unknown as SearchTokenProbeDb,
      getConfig: () => ({ enabled: true }),
      applyOrganizationScope: input.applyOrganizationScope ?? defaultApplyOrganizationScope,
      logDebug: input.logDebug ?? (() => undefined),
    })
    return availability.hasTokens(input.entity, input.tenantId, input.organizationScope)
  }

  return {
    tableExists,
    createAvailability,
    hasTokens: hasTokensDirect,
    invalidatePresenceCache: clearPresenceCache,
  }
}
