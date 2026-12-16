import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentModelPriceSchedule } from '../../data/entities'
import { selectRule } from './costCalculator'
import { buildOverrideScopeFilter, builtinSchedules, envSchedules, modelIdCandidates, pickSchedule, scheduleFromRow } from './priceResolver'
import type { PriceMeter, PriceSchedule } from './types'

/**
 * Read side of the pricing catalog: the effective price of every known model
 * for a tenant (one row per provider/model, resolved exactly like run costing),
 * a model's full version history across sources, the models the connected
 * providers actually serve, and which models the tenant's agents ran on.
 */

const logger = createLogger('agent_orchestrator').child({ component: 'pricing-catalog' })

export type CatalogItem = {
  key: string
  provider: string
  model: string
  source: PriceSchedule['source']
  pricingVersionId: string
  effectiveFrom: string
  currency: string
  inputPer1M: string | null
  cachedInputPer1M: string | null
  cacheWritePer1M: string | null
  outputPer1M: string | null
  contextWindow: number | null
  hasContextTiers: boolean
  hasServiceTiers: boolean
  available: boolean
  usage: { runs: number; agents: number; costMicros: number } | null
}

function standardRate(schedule: PriceSchedule, meter: PriceMeter): string | null {
  return selectRule(schedule.rules, meter, 0, 'standard')?.usdPerMillion ?? null
}

export function toCatalogItem(schedule: PriceSchedule, available: boolean, usage: CatalogItem['usage']): CatalogItem {
  return {
    key: `${schedule.provider}/${schedule.model}`,
    provider: schedule.provider,
    model: schedule.model,
    source: schedule.source,
    pricingVersionId: schedule.id,
    effectiveFrom: schedule.effectiveFrom,
    currency: schedule.currency,
    inputPer1M: standardRate(schedule, 'input'),
    cachedInputPer1M: standardRate(schedule, 'cache_read'),
    cacheWritePer1M: standardRate(schedule, 'cache_write_5m'),
    outputPer1M: standardRate(schedule, 'output'),
    contextWindow: schedule.contextWindow ?? null,
    hasContextTiers: schedule.rules.some((rule) => rule.when?.minPromptTokens),
    hasServiceTiers: schedule.rules.some((rule) => rule.when?.serviceTier && rule.when.serviceTier !== 'standard'),
    available,
    usage,
  }
}

function isVisibleScheduleRow(
  row: AgentModelPriceSchedule,
  tenantId: string | null,
  organizationId: string | null,
): boolean {
  if (row.tenantId == null) return true
  if (!tenantId || row.tenantId !== tenantId) return false
  if (row.organizationId == null) return true
  return Boolean(organizationId && row.organizationId === organizationId)
}

async function loadDbSchedules(
  em: EntityManager,
  tenantId: string | null,
  filter: Record<string, unknown> = {},
  organizationId: string | null = null,
): Promise<AgentModelPriceSchedule[]> {
  const where = {
    ...filter,
    deletedAt: null,
    $or: [
      { tenantId: null },
      ...(tenantId ? [buildOverrideScopeFilter(tenantId, organizationId)] : []),
    ],
  } as FilterQuery<AgentModelPriceSchedule>
  const rows = await findWithDecryption(
    em,
    AgentModelPriceSchedule,
    where,
    { orderBy: { effectiveFrom: 'desc' }, limit: 20_000 },
    { tenantId, organizationId },
  )
  return rows.filter((row) => isVisibleScheduleRow(row, tenantId, organizationId))
}

export type ModelUsage = { runs: number; agents: number; costMicros: number; providers: string[] }

/**
 * Model usage of the tenant's runs in the last `days` days, keyed by model id.
 * `providers` lists the providers whose price version costed those runs, when
 * the version id names one; runs costed before versioning carry none.
 */
export async function loadModelUsage(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string } | null,
  days = 30,
): Promise<Map<string, ModelUsage>> {
  const usage = new Map<string, ModelUsage>()
  if (!scope) return usage
  try {
    const rows = (await em.getConnection().execute(
      `select ar.model,
              count(*)::int as runs,
              count(distinct ar.agent_id)::int as agents,
              coalesce(sum(round(ar.cost_amount * 1000000)), 0)::bigint as cost_micros,
              array_remove(array_agg(distinct coalesce(s.provider, nullif(split_part(split_part(ar.pricing_version_id, ':', 3), '/', 1), ''))), null) as providers
         from agent_runs ar
         left join agent_model_price_schedules s on s.id::text = ar.pricing_version_id
        where ar.tenant_id = ? and ar.organization_id = ? and ar.deleted_at is null and ar.model is not null and ar.created_at >= ?
        group by ar.model`,
      [scope.tenantId, scope.organizationId, new Date(Date.now() - days * 24 * 60 * 60 * 1000)],
    )) as Array<{ model: string; runs: number; agents: number; cost_micros: string | number; providers: string[] | null }>
    for (const row of rows) {
      usage.set(row.model, { runs: row.runs, agents: row.agents, costMicros: Number(row.cost_micros), providers: row.providers ?? [] })
    }
  } catch (error) {
    logger.warn('model usage lookup failed', { error: error instanceof Error ? error.message : String(error) })
    getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code: 'pricing_model_usage_failed' })
  }
  return usage
}

/**
 * One catalog row per used model carries its usage — otherwise every provider
 * that lists the same model id would show the same spend. Preference: the
 * provider that priced the runs, then a provider that serves the model, then
 * the first row in source order.
 */
const SOURCE_PRECEDENCE = ['override', 'env', 'litellm', 'models_dev', 'builtin']

function sourceRank(source: string): number {
  const rank = SOURCE_PRECEDENCE.indexOf(source)
  return rank === -1 ? SOURCE_PRECEDENCE.length : rank
}

export function usageOwnerKeys(
  rows: ReadonlyArray<{ key: string; provider: string; model: string; available: boolean; source: string }>,
  usage: ReadonlyMap<string, ModelUsage>,
): Map<string, string> {
  const owners = new Map<string, string>()
  const byModel = new Map<string, Array<{ key: string; provider: string; available: boolean; source: string }>>()
  for (const row of rows) {
    if (!usage.has(row.model)) continue
    const list = byModel.get(row.model) ?? []
    list.push(row)
    byModel.set(row.model, list)
  }
  for (const [model, candidates] of byModel) {
    const providers = usage.get(model)?.providers ?? []
    const owner =
      candidates.find((row) => providers.includes(row.provider)) ??
      candidates.find((row) => row.available) ??
      [...candidates].sort((left, right) => sourceRank(left.source) - sourceRank(right.source) || left.key.localeCompare(right.key))[0]
    owners.set(owner.key, model)
  }
  return owners
}

export type CatalogQuery = {
  q?: string | null
  provider?: string | null
  onlyAvailable?: boolean
  onlyUsed?: boolean
  models?: readonly string[]
  usage?: ReadonlyMap<string, ModelUsage>
  organizationId?: string | null
}

export async function listEffectiveCatalog(
  em: EntityManager,
  tenantId: string | null,
  query: CatalogQuery,
  availableKeys: ReadonlySet<string>,
  organizationId?: string | null,
): Promise<CatalogItem[]> {
  const effectiveOrganizationId = organizationId !== undefined ? organizationId : (query.organizationId ?? null)
  const models = query.models && query.models.length > 0 ? new Set(query.models) : null
  const rows = await loadDbSchedules(
    em,
    tenantId,
    models ? { model: { $in: [...models] } } : {},
    effectiveOrganizationId,
  )
  const all: PriceSchedule[] = [...rows.map(scheduleFromRow), ...envSchedules(), ...builtinSchedules()].filter(
    (schedule) => !models || models.has(schedule.model),
  )
  const byKey = new Map<string, PriceSchedule[]>()
  for (const schedule of all) {
    const provider = schedule.provider || 'unknown'
    const key = `${provider}/${schedule.model}`
    const list = byKey.get(key) ?? []
    list.push({ ...schedule, provider })
    byKey.set(key, list)
  }
  const usage = query.usage ?? new Map<string, ModelUsage>()
  const now = new Date()
  const needle = query.q?.trim().toLowerCase() ?? ''
  const candidates: Array<{ key: string; provider: string; model: string; available: boolean; source: string; schedule: PriceSchedule }> = []
  for (const [key, schedules] of byKey) {
    const [provider, ...rest] = key.split('/')
    const model = rest.join('/')
    if (query.provider && provider !== query.provider) continue
    if (needle && !key.toLowerCase().includes(needle)) continue
    const picked = pickSchedule(schedules, { model, provider, tenantId, organizationId: effectiveOrganizationId, at: now })
    if (!picked) continue
    const available = availableKeys.has(key) || availableKeys.has(`*/${model}`)
    if (query.onlyAvailable && !available) continue
    candidates.push({ key, provider, model, available, source: picked.source, schedule: picked })
  }
  const owners = usageOwnerKeys(candidates, usage)
  const items: CatalogItem[] = []
  for (const candidate of candidates) {
    const ownedModel = owners.get(candidate.key)
    const modelUsage = ownedModel ? usage.get(ownedModel) ?? null : null
    if (query.onlyUsed && !modelUsage) continue
    items.push(
      toCatalogItem(
        candidate.schedule,
        candidate.available,
        modelUsage ? { runs: modelUsage.runs, agents: modelUsage.agents, costMicros: modelUsage.costMicros } : null,
      ),
    )
  }
  return items.sort(
    (left, right) =>
      Number(!!right.usage) - Number(!!left.usage) ||
      Number(right.available) - Number(left.available) ||
      left.provider.localeCompare(right.provider) ||
      left.model.localeCompare(right.model),
  )
}

export async function listModelHistory(
  em: EntityManager,
  tenantId: string | null,
  provider: string,
  model: string,
<<<<<<< HEAD
): Promise<Array<PriceSchedule & { notes: string | null; retiredAt: string | null; tenantScoped: boolean }>> {
=======
  organizationId: string | null = null,
): Promise<Array<PriceSchedule & { notes: string | null; retiredAt: string | null; tenantScoped: boolean; updatedAt: string | null }>> {
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
  const rows = await findWithDecryption(
    em,
    AgentModelPriceSchedule,
    {
      model,
      provider,
      $or: [
        { tenantId: null },
        ...(tenantId ? [buildOverrideScopeFilter(tenantId, organizationId)] : []),
      ],
    },
    { orderBy: { effectiveFrom: 'desc' }, limit: 200 },
    { tenantId, organizationId },
  )
  const visibleRows = rows.filter((row) => isVisibleScheduleRow(row, tenantId, organizationId))
  const fromDb = visibleRows.map((row) => ({
    ...scheduleFromRow(row),
    notes: row.notes ?? null,
    retiredAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    tenantScoped: row.tenantId != null,
  }))
  const static_ = [...envSchedules(), ...builtinSchedules()]
    .filter((schedule) => schedule.model === model && (!schedule.provider || schedule.provider === provider))
    .map((schedule) => ({ ...schedule, notes: null, retiredAt: null, tenantScoped: false }))
  return [...fromDb, ...static_].sort((left, right) => right.effectiveFrom.localeCompare(left.effectiveFrom))
}

// ── Provider model listing ─────────────────────────────────────────────────────

export type ProviderModels = { provider: string; models: string[]; error: string | null; fetchedAt: string }

type ProviderListing = {
  provider: string
  keyEnv: string
  baseUrlEnv?: string
  defaultBaseUrl: string
  path: string
  headers: (key: string) => Record<string, string>
  parse: (payload: unknown) => string[]
}

function idsFromData(payload: unknown): string[] {
  const data = (payload as { data?: unknown })?.data
  if (!Array.isArray(data)) return []
  return data.flatMap((entry) => (typeof (entry as { id?: unknown })?.id === 'string' ? [(entry as { id: string }).id] : []))
}

const PROVIDER_LISTINGS: ProviderListing[] = [
  {
    provider: 'openai',
    keyEnv: 'OPENAI_API_KEY',
    baseUrlEnv: 'OPENAI_BASE_URL',
    defaultBaseUrl: 'https://api.openai.com/v1',
    path: '/models',
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    parse: idsFromData,
  },
  {
    provider: 'anthropic',
    keyEnv: 'ANTHROPIC_API_KEY',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    path: '/models?limit=1000',
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
    parse: idsFromData,
  },
]

const LISTING_TTL_MS = 10 * 60 * 1000
let listingCache: { at: number; value: ProviderModels[] } | null = null

/**
 * The models each CONFIGURED provider serves, from its own `/models` endpoint
 * with the deployment's key (server-side only — the key never leaves this
 * function). Cached for 10 minutes; a provider failure yields an error code,
 * never a throw. Providers without a key are skipped.
 */
export async function listProviderModels(options: { refresh?: boolean; fetchImpl?: typeof fetch } = {}): Promise<ProviderModels[]> {
  if (!options.refresh && listingCache && Date.now() - listingCache.at < LISTING_TTL_MS) return listingCache.value
  const fetchImpl = options.fetchImpl ?? fetch
  const results = await Promise.all(
    PROVIDER_LISTINGS.map(async (listing): Promise<ProviderModels | null> => {
      const key = process.env[listing.keyEnv]?.trim()
      if (!key) return null
      const baseUrl = (listing.baseUrlEnv ? process.env[listing.baseUrlEnv]?.trim() : '') || listing.defaultBaseUrl
      const fetchedAt = new Date().toISOString()
      try {
        const response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}${listing.path}`, {
          headers: listing.headers(key),
          signal: AbortSignal.timeout(10_000),
        })
        if (!response.ok) return { provider: listing.provider, models: [], error: `http_${response.status}`, fetchedAt }
        const models = listing.parse(await response.json()).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        return { provider: listing.provider, models, error: null, fetchedAt }
      } catch {
        return { provider: listing.provider, models: [], error: 'unreachable', fetchedAt }
      }
    }),
  )
  const value = results.filter((entry): entry is ProviderModels => entry != null)
  listingCache = { at: Date.now(), value }
  return value
}

export function availableKeySet(listings: readonly ProviderModels[]): Set<string> {
  const keys = new Set<string>()
  for (const listing of listings) {
    for (const model of listing.models) {
      for (const candidate of modelIdCandidates(model)) keys.add(`${listing.provider}/${candidate}`)
    }
  }
  return keys
}

/** Provider models no catalog entry prices, directly or through a date-suffixed alias. */
export function unpricedProviderModels(
  listings: readonly ProviderModels[],
  items: readonly Pick<CatalogItem, 'model'>[],
): Array<{ provider: string; model: string }> {
  const priced = new Set(items.map((item) => item.model))
  return listings.flatMap((listing) =>
    listing.models
      .filter((model) => !modelIdCandidates(model).some((candidate) => priced.has(candidate)))
      .map((model) => ({ provider: listing.provider, model })),
  )
}
