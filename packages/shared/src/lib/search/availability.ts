import { sql, type Kysely, type QueryExecutorProvider } from 'kysely'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { lookupSearchTokenEntityTypeId, type SearchTokenDictionaryDatabase } from './dictionary'
import { withSearchTokenStorageModeRetry, type SearchTokenStorageModeExecutor } from './storageMode'

export type OrganizationScope = { ids: string[]; includeNull: boolean }

export type SearchTokenSourceRef = { entity: string; recordIdColumn?: string }

type ProbeExpression = object | string | number | readonly string[] | null

export type SearchTokenProbeQueryBuilder = {
  select: (selection: ProbeExpression) => SearchTokenProbeQueryBuilder
  where: (column: ProbeExpression, operator?: string, value?: ProbeExpression) => SearchTokenProbeQueryBuilder
  limit: (count: number) => SearchTokenProbeQueryBuilder
  executeTakeFirst: () => Promise<object | undefined>
}

export type SearchTokenProbeDb = { selectFrom: (table: string) => SearchTokenProbeQueryBuilder }

export type SearchTokenAvailabilityDebugPayload = {
  entity: string
  tenantId: string | null
  organizationScope?: OrganizationScope | null
  recordIdColumn?: string
  hasTokens?: boolean
  error?: string
}

export type SearchTokenAvailabilityDeps = {
  getDb: () => SearchTokenProbeDb
  getConfig: () => { enabled: boolean }
  applyOrganizationScope: (
    query: SearchTokenProbeQueryBuilder,
    column: string,
    scope: OrganizationScope,
  ) => SearchTokenProbeQueryBuilder
  logDebug: (event: string, payload: SearchTokenAvailabilityDebugPayload) => void
}

export type SearchTokenAvailability = {
  /**
   * The cheap, statically-known half of the decision: search is configured on
   * AND the `search_tokens` table exists. Safe to resolve eagerly (consumers
   * like custom-field source attachment need it before any filter is
   * inspected); once the table is found, the process stops probing for it.
   */
  staticEnabled: () => Promise<boolean>
  /**
   * The expensive half: does `search_tokens` hold any row for this
   * (entity, tenant, organization scope)? Historically the `LIMIT 1` probe
   * could degenerate into a seq scan on a large table (#4723), so callers MUST
   * only ask when the query actually carries a like/ilike filter — use
   * `hasSearchFilter` for the gate. Four layers keep it cheap for the end
   * user: index-usable predicates (no `IS NOT DISTINCT FROM`) served by the
   * dedicated `search_tokens_presence_idx (entity_type, tenant_id,
   * organization_id)` prefix — which makes the MISS as cheap as the hit —
   * sequential scans disabled for the probe so the planner cannot skip that
   * index on a large tenant (#11482), a per-request instance memo, and a
   * process-level TTL cache (`OM_SEARCH_TOKEN_PRESENCE_CACHE_MS`, default 30s)
   * that amortizes the probe across requests. Probe errors (including the
   * probe's own 1 s statement timeout outside a caller transaction) log
   * `search:has-tokens-error`, resolve to `false`, and are never TTL-cached.
   */
  hasTokens: (entity: string, tenantId: string | null, orgScope?: OrganizationScope | null) => Promise<boolean>
  /** First-hit sweep over token sources; logs `search:source-has-tokens` per probed source. */
  anySourceHasTokens: (
    sources: SearchTokenSourceRef[],
    tenantId: string | null,
    orgScope?: OrganizationScope | null,
  ) => Promise<boolean>
}

export function isSearchFilterOp(op: string | null | undefined): boolean {
  return op === 'like' || op === 'ilike'
}

/**
 * The single definition of "this query actually searches". Every consumer of
 * the token-availability answer sits behind a like/ilike guard, so when this
 * returns `false` the `hasTokens` probe's answer would never be read — gate
 * the probe on it.
 */
export function hasSearchFilter(filters: ReadonlyArray<{ op?: string | null }>): boolean {
  return filters.some((filter) => isSearchFilterOp(filter.op))
}

function orgScopeKey(scope: OrganizationScope | null | undefined): string {
  if (!scope) return 'none'
  return `${scope.includeNull ? '1' : '0'}:${[...scope.ids].sort((left, right) => left.localeCompare(right)).join(',')}`
}

const PRESENCE_CACHE_DEFAULT_TTL_MS = 30_000
const PRESENCE_CACHE_MAX_ENTRIES = 10_000
const SEARCH_TOKEN_PRESENCE_CACHE_KEY = Symbol.for('@open-mercato/shared/search-token-presence-cache')

type GlobalSearchTokenPresenceState = {
  presenceCache: Map<string, { value: boolean; expiresAt: number }>
  presentTables: Set<string>
}

// Process-level TTL cache for the token-presence answer stored on `globalThis` so
// standalone Next.js bundles, workers, and CLI commands share a single cache instance.
// Staleness contract: a stale `false` keeps like/ilike on the plain-column fallback for up
// to the TTL after an entity's first tokens are written; a stale `true` routes search
// through an emptied token set for up to the TTL after a purge. Both converge within the
// TTL; set OM_SEARCH_TOKEN_PRESENCE_CACHE_MS=0 to disable and probe per request again.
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

function resolvePresenceCacheTtlMs(): number {
  return parseNumberWithDefault(process.env.OM_SEARCH_TOKEN_PRESENCE_CACHE_MS, PRESENCE_CACHE_DEFAULT_TTL_MS, { integer: true, min: 0 })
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

export function clearSearchTokenPresenceCache(): void {
  const { presenceCache, presentTables } = getGlobalPresenceState()
  presenceCache.clear()
  presentTables.clear()
}

const SEARCH_TOKEN_PROBE_STATEMENT_TIMEOUT = '1000ms'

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

/**
 * Runs the presence probe with sequential scans disabled, because on a large
 * `search_tokens` the planner prefers a `LIMIT 1` seq scan over
 * `search_tokens_presence_idx` and reads tens of millions of rows (#11482).
 * Outside a transaction the probe gets its own short one, so both settings
 * (`enable_seqscan`, and a `statement_timeout` that turns a pathological probe
 * into the error path) end with it and never stay on a pooled connection.
 * Inside the caller's transaction the previous `enable_seqscan` is restored
 * right after the probe; no timeout is set there, since a timeout would abort
 * the caller's whole transaction. Probes sharing one caller transaction run one
 * at a time, so a concurrent probe never saves another probe's `off` as the
 * value to restore. A db without these capabilities is probed as is.
 */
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

/**
 * One place that answers "is token search usable here?" for both query
 * engines, instead of each hand-assembling config + table-existence +
 * token-presence probes with private duplicate helpers and ad-hoc memo maps.
 *
 * Memoization is per instance; engines are constructed per request
 * (`createRequestContainer`), so entries never outlive a request — the same
 * staleness contract the engines' previous per-query join maps had. A
 * rejected table probe is evicted so the next call retries instead of
 * observing a poisoned cache entry.
 */
export function createSearchTokenAvailability(deps: SearchTokenAvailabilityDeps): SearchTokenAvailability {
  const tablePresence = new Map<string, Promise<boolean>>()
  const tokenPresence = new Map<string, Promise<boolean>>()

  const tableExists = (table: string): Promise<boolean> => {
    const { presentTables } = getGlobalPresenceState()
    if (presentTables.has(table)) return Promise.resolve(true)
    const cached = tablePresence.get(table)
    if (cached) return cached
    const probe = (async () => {
      const row = await deps.getDb()
        .selectFrom('information_schema.tables')
        .select(sql<number>`1`.as('one'))
        .where('table_name', '=', table)
        .limit(1)
        .executeTakeFirst()
      if (row) getGlobalPresenceState().presentTables.add(table)
      return !!row
    })()
    tablePresence.set(table, probe)
    probe.catch(() => tablePresence.delete(table))
    return probe
  }

  const probeTokens = async (
    entity: string,
    tenantId: string | null,
    orgScope?: OrganizationScope | null,
  ): Promise<boolean> => withSearchTokenStorageModeRetry(deps.getDb() as SearchTokenStorageModeExecutor, async (mode) => {
    let entityTypeValue: string | number = entity
    if (mode === 'compact_v2') {
      const entityTypeId = await lookupSearchTokenEntityTypeId(
        deps.getDb() as unknown as Kysely<SearchTokenDictionaryDatabase>,
        entity,
      )
      if (entityTypeId === null) return false
      entityTypeValue = entityTypeId
    }
    return withSequentialScansDisabled(deps.getDb(), async (db) => {
      let query = db
        .selectFrom('search_tokens')
        .select(sql<number>`1`.as('one'))
      query = mode === 'compact_v2'
        ? query.where(sql<boolean>`entity_type = ${entityTypeValue}::smallint`)
        : query.where('entity_type', '=', entityTypeValue)
      // Deliberately `= / IS NULL` instead of `IS NOT DISTINCT FROM` (identical semantics
      // for a string|null tenant): the latter cannot serve as an index condition, which is
      // part of why the planner degraded this probe to a seq scan on large tables (#4723).
      // With plain predicates the probe is a pure prefix seek on
      // `search_tokens_presence_idx (entity_type, tenant_id, organization_id)`, making the
      // miss as cheap as the hit.
      query = tenantId == null
        ? query.where('tenant_id', 'is', null)
        : query.where('tenant_id', '=', tenantId)
      if (orgScope) {
        query = deps.applyOrganizationScope(query, 'search_tokens.organization_id', orgScope)
      }
      const row = await query.limit(1).executeTakeFirst()
      return !!row
    })
  })

  const hasTokens = (
    entity: string,
    tenantId: string | null,
    orgScope?: OrganizationScope | null,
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
        const value = await probeTokens(entity, tenantId, orgScope)
        // Only genuine probe results enter the process-level cache — caching an
        // error-driven `false` would pin degraded search for a full TTL after a
        // transient DB failure.
        if (ttlMs > 0) storePresence(key, value, ttlMs)
        return value
      } catch (err) {
        deps.logDebug('search:has-tokens-error', {
          entity,
          tenantId,
          organizationScope: orgScope,
          error: err instanceof Error ? err.message : String(err),
        })
        if ((deps.getDb() as { isTransaction?: boolean }).isTransaction === true) {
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
    staticEnabled: async () => deps.getConfig().enabled && await tableExists('search_tokens'),
    hasTokens,
    anySourceHasTokens: async (sources, tenantId, orgScope) => {
      for (const source of sources) {
        const ok = await hasTokens(source.entity, tenantId, orgScope)
        deps.logDebug('search:source-has-tokens', {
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
