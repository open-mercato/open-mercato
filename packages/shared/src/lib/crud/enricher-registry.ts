/**
 * Response Enricher Registry
 *
 * Global registry for response enrichers using the same globalThis pattern
 * as injection widgets for HMR-safe storage.
 */

import type { EnricherRegistryEntry, EnricherQueryEngineConfig, ResponseEnricher } from './response-enricher'
import { applyResponseEnricherOverridesToEntries } from '../../modules/overrides'

/**
 * Selector for filtering enrichers by execution surface.
 *
 * - `'api-response'`: returns all enrichers matching the entity (existing behavior).
 * - `'query-engine'`: returns only enrichers with `queryEngine.enabled === true`
 *   and matching the specified engine type.
 */
export interface EnricherSurfaceSelector {
  surface: 'api-response' | 'query-engine'
  engine?: 'basic' | 'hybrid'
}

const GLOBAL_ENRICHERS_KEY = '__openMercatoResponseEnrichers__'
const GLOBAL_WATCHED_TABLES_KEY = '__openMercatoEnricherWatchedTables__'

export const VALID_SQL_TABLE_NAME = /^[a-z][a-z0-9_]{0,62}$/

const EMPTY_WATCHED_TABLES: ReadonlySet<string> = new Set<string>()

let _enricherEntries: EnricherRegistryEntry[] | null = null
let _watchedTables: ReadonlySet<string> | null = null

function readGlobalEnrichers(): EnricherRegistryEntry[] | null {
  try {
    const value = (globalThis as Record<string, unknown>)[GLOBAL_ENRICHERS_KEY]
    return Array.isArray(value) ? (value as EnricherRegistryEntry[]) : null
  } catch {
    return null
  }
}

function writeGlobalEnrichers(entries: EnricherRegistryEntry[]) {
  try {
    ;(globalThis as Record<string, unknown>)[GLOBAL_ENRICHERS_KEY] = entries
  } catch {
    // ignore global assignment failures
  }
}

function readGlobalWatchedTables(): ReadonlySet<string> | null {
  try {
    const value = (globalThis as Record<string, unknown>)[GLOBAL_WATCHED_TABLES_KEY]
    return value instanceof Set ? (value as ReadonlySet<string>) : null
  } catch {
    return null
  }
}

function writeGlobalWatchedTables(tables: ReadonlySet<string>) {
  try {
    ;(globalThis as Record<string, unknown>)[GLOBAL_WATCHED_TABLES_KEY] = tables
  } catch {
    // ignore global assignment failures
  }
}

function validateAndCollectPresenceGuardTables(enricher: ResponseEnricher, target: Set<string>): void {
  const guard = enricher.presenceGuard
  if (!guard) return

  if (!Array.isArray(guard.tables) || guard.tables.length === 0) {
    throw new Error(
      `ResponseEnricher "${enricher.id}" declares presenceGuard with an empty tables list`,
    )
  }

  if (enricher.cacheableOnListHit === true) {
    throw new Error(
      `ResponseEnricher "${enricher.id}" cannot combine presenceGuard with cacheableOnListHit: true`,
    )
  }

  for (const table of guard.tables) {
    if (typeof table !== 'string' || !VALID_SQL_TABLE_NAME.test(table)) {
      throw new Error(
        `ResponseEnricher "${enricher.id}" declares invalid presenceGuard table name "${String(table)}"`,
      )
    }
    target.add(table)
  }
}

/**
 * Register response enrichers from all modules.
 * Called during bootstrap after generated enrichers are imported.
 */
export function registerResponseEnrichers(
  entries: Array<{ moduleId: string; enrichers: ResponseEnricher[] }>,
) {
  const finalEntries = applyResponseEnricherOverridesToEntries(entries)
  const flat: EnricherRegistryEntry[] = []
  const watchedTables = new Set<string>()
  for (const entry of finalEntries) {
    for (const enricher of entry.enrichers) {
      validateAndCollectPresenceGuardTables(enricher, watchedTables)
      flat.push({ moduleId: entry.moduleId, enricher })
    }
  }
  flat.sort((a, b) => (b.enricher.priority ?? 0) - (a.enricher.priority ?? 0))
  _enricherEntries = flat
  _watchedTables = watchedTables
  writeGlobalEnrichers(flat)
  writeGlobalWatchedTables(watchedTables)
}

/**
 * Get the set of physical SQL table names watched by registered presence-guarded enrichers.
 */
export function getEnricherWatchedTables(): ReadonlySet<string> {
  const globalTables = readGlobalWatchedTables()
  if (globalTables) return globalTables
  return _watchedTables ?? EMPTY_WATCHED_TABLES
}

/**
 * Check whether a physical SQL table name is watched by any registered presence-guarded enricher.
 */
export function isEnricherWatchedTable(tableName: string): boolean {
  return getEnricherWatchedTables().has(tableName)
}

/**
 * Get all registered response enrichers.
 */
export function getResponseEnrichers(): EnricherRegistryEntry[] {
  const globalEntries = readGlobalEnrichers()
  if (globalEntries) return globalEntries
  if (!_enricherEntries) {
    return []
  }
  return _enricherEntries
}

/**
 * Get enrichers targeting a specific entity, sorted by priority (higher first).
 *
 * When `selector` is omitted the function returns all enrichers for the entity
 * (backward compatible with existing callers).
 *
 * When `selector.surface === 'api-response'` — same as omitted (all enrichers).
 * When `selector.surface === 'query-engine'` — returns only enrichers with
 * `queryEngine.enabled === true` and matching `engines` (defaults to both).
 */
export function getEnrichersForEntity(
  targetEntity: string,
  selector?: EnricherSurfaceSelector,
): EnricherRegistryEntry[] {
  const entityEntries = getResponseEnrichers().filter(
    (entry) =>
      entry.enricher.targetEntity === targetEntity || entry.enricher.targetEntity === '*',
  )

  if (!selector || selector.surface === 'api-response') {
    return entityEntries
  }

  return entityEntries.filter((entry) => {
    const qeConfig: EnricherQueryEngineConfig | undefined = entry.enricher.queryEngine
    if (!qeConfig || !qeConfig.enabled) return false
    if (selector.engine && qeConfig.engines && qeConfig.engines.length > 0) {
      return qeConfig.engines.includes(selector.engine)
    }
    return true
  })
}
