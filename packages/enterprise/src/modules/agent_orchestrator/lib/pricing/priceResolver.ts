import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentModelPriceSchedule } from '../../data/entities'
import { BUILTIN_PRICE_SNAPSHOT } from './builtinSnapshot'
import { toDecimalString } from './costCalculator'
import { expandCompactSnapshot } from './snapshot'
import { sortRules } from './sources'
import { modelIdCandidates } from './modelIds'
import { PRICE_METERS, SERVICE_TIERS, type PriceRule, type PriceSchedule, type PriceSource } from './types'

/**
 * Resolves the price schedule in force for a model at a point in time.
 *
 * Highest priority first, each taking the newest version with
 * `effective_from ≤ at` (a run older than every catalog version falls back to
 * the oldest catalog version; tenant overrides never apply backwards):
 *   1. the tenant's `override` row (negotiated / regional / not-yet-public price);
 *   2. the deployment env `OM_AGENT_MODEL_PRICING` (legacy input/output pairs);
 *   3. the synced global `litellm` row;
 *   4. the synced global `models_dev` row;
 *   5. the built-in dated snapshot shipped in code.
 *
 * Model ids are matched tolerantly: exact, after a `provider/` or region
 * prefix (`azure/eu/gpt-6.1-sol`), and with a date suffix stripped
 * (`claude-haiku-4-5-20251001`). A schedule of the run's provider wins over
 * the same model id under another provider.
 */

const logger = createLogger('agent_orchestrator').child({ component: 'price-resolver' })

const SOURCE_RANK: Record<PriceSource, number> = {
  override: 0,
  env: 1,
  litellm: 2,
  models_dev: 3,
  builtin: 4,
}

let builtinIndex: Map<string, PriceSchedule[]> | null = null

function indexBuiltin(): Map<string, PriceSchedule[]> {
  if (builtinIndex) return builtinIndex
  const index = new Map<string, PriceSchedule[]>()
  for (const schedule of expandCompactSnapshot(BUILTIN_PRICE_SNAPSHOT)) {
    const list = index.get(schedule.model) ?? []
    list.push(schedule)
    index.set(schedule.model, list)
  }
  builtinIndex = index
  return index
}

export function builtinSchedules(): PriceSchedule[] {
  return [...indexBuiltin().values()].flat()
}

export { modelIdCandidates }

function isPriceRule(value: unknown): value is PriceRule {
  if (!value || typeof value !== 'object') return false
  const rule = value as Record<string, unknown>
  if (typeof rule.meter !== 'string' || !(PRICE_METERS as readonly string[]).includes(rule.meter)) return false
  if (typeof rule.usdPerMillion !== 'string' || !/^\d+(\.\d+)?$/.test(rule.usdPerMillion)) return false
  const when = rule.when
  if (when === undefined) return true
  if (!when || typeof when !== 'object') return false
  const tier = (when as Record<string, unknown>).serviceTier
  return tier === undefined || (SERVICE_TIERS as readonly string[]).includes(tier as string)
}

export function scheduleFromRow(row: AgentModelPriceSchedule): PriceSchedule {
  const rules = (Array.isArray(row.rules) ? row.rules : []).filter(isPriceRule)
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    effectiveFrom: row.effectiveFrom.toISOString(),
    source: (['override', 'litellm', 'models_dev'].includes(row.source) ? row.source : 'override') as PriceSource,
    currency: row.currency || 'USD',
    rules: sortRules(rules),
    contextWindow: row.contextWindow ?? null,
    organizationId: row.organizationId ?? null,
  }
}

/** `OM_AGENT_MODEL_PRICING` → env-sourced schedules (legacy `{ inputPer1M, outputPer1M }` pairs). */
export function envSchedules(raw: string | undefined = process.env.OM_AGENT_MODEL_PRICING): PriceSchedule[] {
  if (!raw || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const schedules: PriceSchedule[] = []
    for (const [model, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const record = entry as Record<string, unknown> | null
      const input = record?.inputPer1M
      const output = record?.outputPer1M
      if (typeof input !== 'number' || typeof output !== 'number' || input < 0 || output < 0) continue
      schedules.push({
        id: `env:${model}`,
        provider: model.includes('/') ? model.split('/')[0] : '',
        model: model.includes('/') ? model.slice(model.indexOf('/') + 1) : model,
        effectiveFrom: new Date(0).toISOString(),
        source: 'env',
        currency: 'USD',
        rules: [
          { meter: 'input', usdPerMillion: toDecimalString(input) },
          { meter: 'output', usdPerMillion: toDecimalString(output) },
        ],
      })
    }
    return schedules
  } catch {
    logger.warn('OM_AGENT_MODEL_PRICING is not valid JSON; ignored')
    return []
  }
}

export type PriceLookup = {
  model: string | null | undefined
  provider?: string | null
  tenantId?: string | null
  organizationId?: string | null
  at?: Date
}

function isOverrideEligibleForOrganization(schedule: PriceSchedule, organizationId?: string | null): boolean {
  if (schedule.source !== 'override') return true
  if (schedule.organizationId == null) return true
  return Boolean(organizationId && schedule.organizationId === organizationId)
}

/**
 * Pure ranking: the schedule in force among `candidates` for the lookup.
 * Exported for tests; callers use {@link resolvePriceSchedule}.
 */
export function pickSchedule(candidates: PriceSchedule[], lookup: PriceLookup): PriceSchedule | null {
  if (!lookup.model) return null
  const at = (lookup.at ?? new Date()).toISOString()
  const ids = modelIdCandidates(lookup.model)
  const provider = lookup.provider?.toLowerCase() ?? null
  const matching = candidates.filter(
    (schedule) => ids.includes(schedule.model) && isOverrideEligibleForOrganization(schedule, lookup.organizationId),
  )
  const inForce = matching.filter((schedule) => schedule.effectiveFrom <= at)
  // A run older than every catalog version (the built-in snapshot and synced rows
  // are dated when they were published) is priced at the OLDEST catalog version
  // instead of staying unpriced. Tenant overrides never apply before their date.
  const backdated = inForce.length === 0
  const eligible = backdated ? matching.filter((schedule) => schedule.source !== 'override') : inForce
  if (eligible.length === 0) return null
  // A schedule without a provider (legacy `OM_AGENT_MODEL_PRICING` keys such as
  // `gpt-4o`) prices that model under every provider.
  const sameProvider = provider
    ? eligible.filter((schedule) => schedule.provider === '' || schedule.provider.toLowerCase() === provider)
    : []
  const pool = sameProvider.length > 0 ? sameProvider : eligible
  return [...pool].sort((left, right) => {
    const rank = SOURCE_RANK[left.source] - SOURCE_RANK[right.source]
    if (rank !== 0) return rank
    if (left.source === 'override' && right.source === 'override' && lookup.organizationId) {
      const leftOrgRank = left.organizationId === lookup.organizationId ? 0 : 1
      const rightOrgRank = right.organizationId === lookup.organizationId ? 0 : 1
      if (leftOrgRank !== rightOrgRank) return leftOrgRank - rightOrgRank
    }
    const idRank = ids.indexOf(left.model) - ids.indexOf(right.model)
    if (idRank !== 0) return idRank
    return backdated
      ? left.effectiveFrom.localeCompare(right.effectiveFrom)
      : right.effectiveFrom.localeCompare(left.effectiveFrom)
  })[0]
}

export function buildOverrideScopeFilter(
  tenantId: string,
  organizationId?: string | null,
): FilterQuery<AgentModelPriceSchedule> {
  return organizationId
    ? { tenantId, source: 'override', $or: [{ organizationId }, { organizationId: null }] }
    : { tenantId, source: 'override', organizationId: null }
}

/** DB + env + builtin schedules that could price this model for this tenant/organization. */
export async function loadScheduleCandidates(em: EntityManager, lookup: PriceLookup): Promise<PriceSchedule[]> {
  if (!lookup.model) return []
  const ids = modelIdCandidates(lookup.model)
  let rows: AgentModelPriceSchedule[] = []
  try {
    rows = await findWithDecryption(
      em,
      AgentModelPriceSchedule,
      {
        model: { $in: ids },
        deletedAt: null,
        $or: [
          { tenantId: null },
          ...(lookup.tenantId ? [buildOverrideScopeFilter(lookup.tenantId, lookup.organizationId)] : []),
        ],
      },
      { orderBy: { effectiveFrom: 'desc' }, limit: 200 },
      { tenantId: lookup.tenantId ?? null, organizationId: lookup.organizationId ?? null },
    )
  } catch (error) {
    logger.warn('price schedule lookup failed; using built-in prices', {
      error: error instanceof Error ? error.message : String(error),
    })
    getTelemetryRuntime()?.reportError(error, { module: 'agent_orchestrator', code: 'pricing_schedule_lookup_failed' })
  }
  const builtin = ids.flatMap((id) => indexBuiltin().get(id) ?? [])
  const env = envSchedules().filter((schedule) => ids.includes(schedule.model))
  return [
    ...rows
      .filter((row) => {
        if (row.tenantId == null) return true
        if (row.tenantId !== lookup.tenantId) return false
        if (row.organizationId == null) return true
        return Boolean(lookup.organizationId && row.organizationId === lookup.organizationId)
      })
      .map(scheduleFromRow),
    ...env,
    ...builtin,
  ]
}

export async function resolvePriceSchedule(em: EntityManager, lookup: PriceLookup): Promise<PriceSchedule | null> {
  return pickSchedule(await loadScheduleCandidates(em, lookup), lookup)
}

/** Synchronous resolution without the DB (env + builtin) — for paths that have no EntityManager. */
export function resolveStaticPriceSchedule(lookup: PriceLookup): PriceSchedule | null {
  if (!lookup.model) return null
  const ids = modelIdCandidates(lookup.model)
  const candidates = [...envSchedules().filter((schedule) => ids.includes(schedule.model)), ...ids.flatMap((id) => indexBuiltin().get(id) ?? [])]
  return pickSchedule(candidates, lookup)
}
