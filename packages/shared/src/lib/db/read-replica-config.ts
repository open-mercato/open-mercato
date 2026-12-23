import { parseCommaSeparatedList } from '../string'
import type { DatabaseExecutionSource } from './runtime'

export const DEFAULT_READ_REPLICA_SOURCES: readonly DatabaseExecutionSource[] = Object.freeze([
  'api',
  'page',
  'portal',
  'public-token',
])

const ROUTABLE_SOURCES: ReadonlySet<DatabaseExecutionSource> = new Set<DatabaseExecutionSource>([
  'api',
  'page',
  'portal',
  'public-token',
  'worker',
  'event',
  'scheduler',
  'cli',
])

const FORBIDDEN_SOURCES: ReadonlySet<string> = new Set(['maintenance', 'identity'])

const DEFAULT_FAILURE_COOLDOWN_MS = 30_000

export const MODULE_READ_URL_PREFIX = 'DATABASE_READ_URL__'

const MODULE_ID_PATTERN = /^[a-z][a-z0-9_]*$/

export type ReadReplicaConfig = Readonly<{
  /** Replicas shared by every module without its own list. */
  urls: readonly string[]
  /**
   * Dedicated replicas per module id (`DATABASE_READ_URL__<MODULE_ID>`). A module
   * whose list held only the primary keeps an empty entry: it reads from the
   * primary rather than from the shared replicas.
   */
  moduleUrls: ReadonlyMap<string, readonly string[]>
  sources: ReadonlySet<DatabaseExecutionSource>
  poolMin: number
  poolMax: number
  failureCooldownMs: number
  maxLagMs: number | undefined
  droppedPrimaryDuplicate: boolean
}>

export class ReadReplicaConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReadReplicaConfigError'
  }
}

/**
 * Renders a connection URL without credentials, path or query so it is safe to
 * put in an error message or a log line.
 */
export function redactDatabaseUrl(value: string): string {
  try {
    const url = new URL(value)
    return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}`
  } catch {
    return '<unparseable url>'
  }
}

function normalizeComparableUrl(value: string): string {
  try {
    const url = new URL(value)
    const protocol = url.protocol === 'postgres:' ? 'postgresql:' : url.protocol
    return `${protocol}//${url.username}@${url.hostname}:${url.port || '5432'}${url.pathname}`
  } catch {
    return value
  }
}

function parseReplicaUrl(entry: string): string {
  let url: URL
  try {
    url = new URL(entry)
  } catch {
    throw new ReadReplicaConfigError(`[internal] DATABASE_READ_URL entry is not a valid URL (${redactDatabaseUrl(entry)})`)
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new ReadReplicaConfigError(
      `[internal] DATABASE_READ_URL entries must use postgres:// or postgresql:// (${redactDatabaseUrl(entry)})`,
    )
  }
  if (!url.hostname) {
    throw new ReadReplicaConfigError(`[internal] DATABASE_READ_URL entry has no host (${redactDatabaseUrl(entry)})`)
  }
  return entry
}

function parseSources(raw: string | undefined): ReadonlySet<DatabaseExecutionSource> {
  const tokens = parseCommaSeparatedList(raw).map((token) => token.toLowerCase())
  if (tokens.length === 0) return new Set(DEFAULT_READ_REPLICA_SOURCES)
  if (tokens.includes('none')) {
    if (tokens.length > 1) {
      throw new ReadReplicaConfigError('[internal] DATABASE_READ_SOURCES cannot combine "none" with other sources')
    }
    return new Set()
  }
  const sources = new Set<DatabaseExecutionSource>()
  for (const token of tokens) {
    if (FORBIDDEN_SOURCES.has(token)) {
      throw new ReadReplicaConfigError(`[internal] DATABASE_READ_SOURCES cannot include "${token}"; it must always use the primary`)
    }
    if (!ROUTABLE_SOURCES.has(token as DatabaseExecutionSource)) {
      throw new ReadReplicaConfigError(`[internal] DATABASE_READ_SOURCES contains an unknown source "${token}"`)
    }
    sources.add(token as DatabaseExecutionSource)
  }
  return sources
}

function parseNonNegativeInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw.trim())
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ReadReplicaConfigError(`[internal] ${name} must be a non-negative integer`)
  }
  return parsed
}

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const parsed = Number(raw.trim())
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ReadReplicaConfigError(`[internal] ${name} must be a positive integer`)
  }
  return parsed
}

/**
 * Reads the read-replica settings. Returns `null` when neither `DATABASE_READ_URL`
 * nor any `DATABASE_READ_URL__<MODULE_ID>` is set. A config with no URL left
 * (every entry was the primary) also means "off"; `droppedPrimaryDuplicate` lets
 * the caller warn. Invalid
 * values throw a `ReadReplicaConfigError` so a misconfiguration stops startup
 * instead of silently routing nothing.
 */
export function resolveReadReplicaConfig(
  env: NodeJS.ProcessEnv,
  primaryPoolMax: number,
): ReadReplicaConfig | null {
  const moduleEntries = Object.keys(env)
    .filter((key) => key.startsWith(MODULE_READ_URL_PREFIX))
    .sort((left, right) => left.localeCompare(right))
    .map((key) => [key, parseCommaSeparatedList(env[key])] as const)
    .filter(([, entries]) => entries.length > 0)
  const globalEntries = parseCommaSeparatedList(env.DATABASE_READ_URL)
  if (globalEntries.length === 0 && moduleEntries.length === 0) return null
  const primary = env.DATABASE_URL ? normalizeComparableUrl(env.DATABASE_URL) : null
  let droppedPrimaryDuplicate = false
  const normalizeList = (entries: readonly string[]): string[] => {
    const seen = new Set<string>()
    const urls: string[] = []
    for (const entry of entries) {
      const url = parseReplicaUrl(entry)
      const comparable = normalizeComparableUrl(url)
      if (primary && comparable === primary) {
        droppedPrimaryDuplicate = true
        continue
      }
      if (seen.has(comparable)) continue
      seen.add(comparable)
      urls.push(url)
    }
    return urls
  }
  const urls = normalizeList(globalEntries)
  const moduleUrls = new Map<string, readonly string[]>()
  for (const [key, entries] of moduleEntries) {
    const moduleId = key.slice(MODULE_READ_URL_PREFIX.length).toLowerCase()
    if (!MODULE_ID_PATTERN.test(moduleId)) {
      throw new ReadReplicaConfigError(`[internal] ${key} does not name a module id (expected ${MODULE_READ_URL_PREFIX}<MODULE_ID>)`)
    }
    if (moduleUrls.has(moduleId)) {
      throw new ReadReplicaConfigError(`[internal] Read replicas for module "${moduleId}" are configured more than once (${key})`)
    }
    moduleUrls.set(moduleId, Object.freeze(normalizeList(entries)))
  }
  const sources = parseSources(env.DATABASE_READ_SOURCES)
  const poolMax = parseNonNegativeInt(env.DB_READ_POOL_MAX, 'DB_READ_POOL_MAX', primaryPoolMax)
  const poolMin = parseNonNegativeInt(env.DB_READ_POOL_MIN, 'DB_READ_POOL_MIN', 0)
  if (poolMax < 1) throw new ReadReplicaConfigError('[internal] DB_READ_POOL_MAX must be at least 1')
  if (poolMin > poolMax) throw new ReadReplicaConfigError('[internal] DB_READ_POOL_MIN cannot exceed DB_READ_POOL_MAX')
  const config: ReadReplicaConfig = Object.freeze({
    urls: Object.freeze(urls),
    moduleUrls,
    sources,
    poolMin,
    poolMax,
    failureCooldownMs: parseNonNegativeInt(
      env.DATABASE_READ_FAILURE_COOLDOWN_MS,
      'DATABASE_READ_FAILURE_COOLDOWN_MS',
      DEFAULT_FAILURE_COOLDOWN_MS,
    ),
    maxLagMs: parsePositiveInt(env.DATABASE_READ_MAX_LAG_MS, 'DATABASE_READ_MAX_LAG_MS'),
    droppedPrimaryDuplicate,
  })
  return config
}
