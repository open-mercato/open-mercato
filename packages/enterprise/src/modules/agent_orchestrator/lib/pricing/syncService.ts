import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { AgentModelPriceSchedule } from '../../data/entities'
import { findDiscrepancies, parseLiteLlmCatalog, parseModelsDevCatalog, rulesContentHash, type PriceDiscrepancy } from './sources'
import type { PriceSchedule } from './types'

const logger = createLogger('agent_orchestrator').child({ component: 'pricing-sync' })

export const DEFAULT_LITELLM_PRICES_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
export const DEFAULT_MODELS_DEV_URL = 'https://models.dev/api.json'
export const DEFAULT_PRICING_DIFF_THRESHOLD_PCT = 5

const FETCH_TIMEOUT_MS = 30_000
const INSERT_CHUNK = 500

export type PricingSyncSourceResult = {
  source: 'litellm' | 'models_dev'
  url: string
  fetched: number
  inserted: number
  error: string | null
}

export type PricingSyncResult = {
  skipped: boolean
  startedAt: string
  sources: PricingSyncSourceResult[]
  compared: number
  discrepanciesOpened: number
  discrepanciesOutdated: number
}

export type PricingSyncConfig = {
  enabled: boolean
  litellmUrl: string
  modelsDevUrl: string
  thresholdPct: number
}

function httpUrl(raw: string | undefined, fallback: string): string {
  const value = raw?.trim()
  if (!value) return fallback
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : fallback
  } catch {
    return fallback
  }
}

export function readPricingSyncConfig(env: NodeJS.ProcessEnv = process.env): PricingSyncConfig {
  const rawSync = env.OM_AGENT_PRICING_SYNC?.trim().toLowerCase()
  const threshold = Number(env.OM_AGENT_PRICING_DIFF_THRESHOLD)
  return {
    enabled: rawSync === 'off' ? false : parseBooleanWithDefault(rawSync, true),
    litellmUrl: httpUrl(env.OM_AGENT_PRICING_LITELLM_URL, DEFAULT_LITELLM_PRICES_URL),
    modelsDevUrl: httpUrl(env.OM_AGENT_PRICING_MODELS_DEV_URL, DEFAULT_MODELS_DEV_URL),
    thresholdPct: Number.isFinite(threshold) && threshold > 0 ? threshold : DEFAULT_PRICING_DIFF_THRESHOLD_PCT,
  }
}

async function fetchJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(`[internal] HTTP ${response.status} from ${new URL(url).host}`)
  return response.json()
}

type LatestRow = { provider: string; model: string; source: string; content_hash: string | null }

async function loadLatestHashes(em: EntityManager): Promise<Map<string, string | null>> {
  const rows = (await em.getConnection().execute(
    `select distinct on (provider, model, source) provider, model, source, content_hash
       from agent_model_price_schedules
      where tenant_id is null and deleted_at is null and source in ('litellm', 'models_dev')
      order by provider, model, source, effective_from desc`,
    [],
  )) as LatestRow[]
  return new Map(rows.map((row) => [`${row.source}|${row.provider}|${row.model}`, row.content_hash]))
}

export function changedSchedules(schedules: readonly PriceSchedule[], latest: ReadonlyMap<string, string | null>): PriceSchedule[] {
  const seen = new Set<string>()
  const changed: PriceSchedule[] = []
  for (const schedule of schedules) {
    const key = `${schedule.source}|${schedule.provider}|${schedule.model}`
    if (seen.has(key)) continue
    seen.add(key)
    if (latest.get(key) === rulesContentHash(schedule.rules)) continue
    changed.push(schedule)
  }
  return changed
}

async function insertSchedules(em: EntityManager, schedules: readonly PriceSchedule[], effectiveFrom: Date): Promise<number> {
  for (let start = 0; start < schedules.length; start += INSERT_CHUNK) {
    const chunk = schedules.slice(start, start + INSERT_CHUNK).map((schedule) => ({
      tenantId: null,
      organizationId: null,
      provider: schedule.provider,
      model: schedule.model,
      source: schedule.source,
      effectiveFrom,
      currency: schedule.currency,
      rules: schedule.rules as unknown as Array<Record<string, unknown>>,
      contextWindow: schedule.contextWindow ?? null,
      contentHash: rulesContentHash(schedule.rules),
      createdAt: effectiveFrom,
      updatedAt: effectiveFrom,
    }))
    await em.insertMany(AgentModelPriceSchedule, chunk)
  }
  return schedules.length
}

export function crossCheck(primary: readonly PriceSchedule[], check: readonly PriceSchedule[], thresholdPct: number): { compared: Set<string>; found: PriceDiscrepancy[] } {
  const byKey = new Map(check.map((schedule) => [`${schedule.provider}/${schedule.model}`, schedule]))
  const compared = new Set<string>()
  const found: PriceDiscrepancy[] = []
  for (const schedule of primary) {
    const key = `${schedule.provider}/${schedule.model}`
    const other = byKey.get(key)
    if (!other || compared.has(key)) continue
    compared.add(key)
    found.push(...findDiscrepancies(schedule, other, thresholdPct))
  }
  return { compared, found }
}

async function recordDiscrepancies(
  em: EntityManager,
  compared: ReadonlySet<string>,
  found: readonly PriceDiscrepancy[],
  now: Date,
): Promise<{ opened: number; outdated: number }> {
  const connection = em.getConnection()
  let opened = 0
  for (const entry of found) {
    const inserted = (await connection.execute(
      `insert into agent_pricing_discrepancies
         (provider, model, meter, primary_source, primary_value, check_source, check_value, diff_pct, status, detected_at, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
       on conflict on constraint agent_pricing_discrepancies_key_uq do nothing
       returning id`,
      [entry.provider, entry.model, entry.meter, entry.primarySource, entry.primaryValue, entry.checkSource, entry.checkValue, entry.diffPct, now, now, now],
    )) as Array<{ id: string }>
    opened += inserted.length
  }
  const current = new Set(found.map((entry) => `${entry.provider}/${entry.model}|${entry.meter}|${entry.primaryValue}|${entry.checkValue}`))
  const open = (await connection.execute(
    `select id, provider, model, meter, primary_value, check_value from agent_pricing_discrepancies where status = 'open'`,
    [],
  )) as Array<{ id: string; provider: string; model: string; meter: string; primary_value: string; check_value: string }>
  const stale = open
    .filter((row) => compared.has(`${row.provider}/${row.model}`))
    .filter((row) => !current.has(`${row.provider}/${row.model}|${row.meter}|${row.primary_value}|${row.check_value}`))
    .map((row) => row.id)
  if (stale.length > 0) {
    await connection.execute(
      `update agent_pricing_discrepancies set status = 'outdated', resolved_at = ?, updated_at = ? where id in (${stale.map(() => '?').join(', ')})`,
      [now, now, ...stale],
    )
  }
  return { opened, outdated: stale.length }
}

/**
 * Daily price-catalog sync (spec: Sync job and review queue). Fetches LiteLLM
 * (primary) and models.dev (cross-check), inserts a new global version only for
 * models whose rules changed, and records meters where the two sources disagree
 * by more than the threshold. A source that fails keeps its last rows and is
 * reported; the other source still syncs.
 */
export async function syncPriceCatalog(
  em: EntityManager,
  options: { fetchImpl?: typeof fetch; now?: Date; config?: PricingSyncConfig } = {},
): Promise<PricingSyncResult> {
  const config = options.config ?? readPricingSyncConfig()
  const now = options.now ?? new Date()
  const result: PricingSyncResult = { skipped: false, startedAt: now.toISOString(), sources: [], compared: 0, discrepanciesOpened: 0, discrepanciesOutdated: 0 }
  if (!config.enabled) return { ...result, skipped: true }
  const fetchImpl = options.fetchImpl ?? fetch
  const effectiveFrom = now.toISOString()
  const latest = await loadLatestHashes(em)
  const parsed: Record<'litellm' | 'models_dev', PriceSchedule[]> = { litellm: [], models_dev: [] }
  const sources: Array<{ source: 'litellm' | 'models_dev'; url: string; parse: (payload: unknown) => PriceSchedule[] }> = [
    { source: 'litellm', url: config.litellmUrl, parse: (payload) => parseLiteLlmCatalog(payload, effectiveFrom) },
    { source: 'models_dev', url: config.modelsDevUrl, parse: (payload) => parseModelsDevCatalog(payload, effectiveFrom) },
  ]
  for (const entry of sources) {
    const sourceResult: PricingSyncSourceResult = { source: entry.source, url: entry.url, fetched: 0, inserted: 0, error: null }
    try {
      const schedules = entry.parse(await fetchJson(entry.url, fetchImpl))
      if (schedules.length === 0) throw new Error(`[internal] ${entry.source} returned no priced models`)
      parsed[entry.source] = schedules
      sourceResult.fetched = schedules.length
      sourceResult.inserted = await insertSchedules(em, changedSchedules(schedules, latest), now)
    } catch (error) {
      sourceResult.error = error instanceof Error ? error.message : String(error)
      logger.warn('pricing source sync failed', { source: entry.source, error: sourceResult.error })
      getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code: 'agent_orchestrator.pricing_sync_failed' })
    }
    result.sources.push(sourceResult)
  }
  if (parsed.litellm.length > 0 && parsed.models_dev.length > 0) {
    const { compared, found } = crossCheck(parsed.litellm, parsed.models_dev, config.thresholdPct)
    const recorded = await recordDiscrepancies(em, compared, found, now)
    result.compared = compared.size
    result.discrepanciesOpened = recorded.opened
    result.discrepanciesOutdated = recorded.outdated
  }
  return result
}
