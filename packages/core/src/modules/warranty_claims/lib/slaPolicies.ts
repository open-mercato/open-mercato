import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { WarrantyClaimSettings } from '../data/entities'
import { readOrganizationId } from './assigneeNames'
import { slaAtRiskAt, type SlaPolicy } from './businessHours'
import { SLA_EXCLUDED_STATUSES, type SlaPolicies } from './deskFilters'
import { WARRANTY_CLAIM_SETTINGS_DEFAULTS } from './settings'

export async function loadSlaPolicies(
  em: EntityManager,
  tenantId: string,
  organizationIds?: readonly string[] | null,
): Promise<SlaPolicies> {
  const defaults = WARRANTY_CLAIM_SETTINGS_DEFAULTS
  const byOrganization = new Map<string, SlaPolicy>()
  if (organizationIds?.length === 0) return { defaults, byOrganization }
  const settings = await em.find(WarrantyClaimSettings, {
    tenantId,
    ...(organizationIds ? { organizationId: { $in: [...organizationIds] } } : {}),
    deletedAt: null,
  }, { fields: ['organizationId', 'slaHours', 'slaAtRiskThresholdPct', 'businessHours'] })
  for (const row of settings) {
    byOrganization.set(row.organizationId, {
      slaHours: row.slaHours ?? defaults.slaHours,
      slaAtRiskThresholdPct: row.slaAtRiskThresholdPct ?? defaults.slaAtRiskThresholdPct,
      businessHours: row.businessHours,
    })
  }
  return { defaults, byOrganization }
}

const logger = createLogger('warranty_claims')
const excludedStatuses = new Set<string>(SLA_EXCLUDED_STATUSES)

// Filter and afterList share a request, but the CRUD factory copies the context.
// Only cache the filter's full scoped result, never a partial page of settings.
const filterPolicies = new WeakMap<Request, Promise<SlaPolicies>>()

export function loadFilterSlaPolicies(
  em: EntityManager, request: Request | undefined, tenantId: string, organizationIds: string[] | null,
) {
  const policies = loadSlaPolicies(em, tenantId, organizationIds)
  if (request) filterPolicies.set(request, policies)
  return policies
}

const OPTIONAL_SETTINGS_TIMEOUT_MS = 1500

export async function decorateSlaRiskTimes(
  items: unknown[],
  context: {
    container: { resolve: (name: string) => unknown }
    tenantId: string | null
    organizationId: string | null
    request?: Request
  },
) {
  if (!context.tenantId) return
  const active = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    row.slaAtRiskAt = null
    if (!row.submittedAt || row.slaPausedAt || excludedStatuses.has(String(row.status))) continue
    const due = typeof row.slaDueAt === 'string' ? new Date(row.slaDueAt) : null
    const organizationId = readOrganizationId(row) ?? context.organizationId
    if (due && Number.isFinite(due.getTime()) && organizationId) active.push({ row, due, organizationId })
  }
  if (!active.length) return
  const ids = [...new Set(active.map(({ organizationId }) => organizationId))]
  // A slow optional badge must not prevent opening a claim. A filtered list,
  // by contrast, requires its settings and propagates lookup errors.
  let timer: ReturnType<typeof setTimeout> | undefined
  let policies: SlaPolicies | null
  try {
    const lookup = (context.request && filterPolicies.get(context.request))
      ?? loadSlaPolicies(context.container.resolve('em') as EntityManager, context.tenantId, ids)
    policies = await Promise.race([
      lookup,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), OPTIONAL_SETTINGS_TIMEOUT_MS)
      }),
    ])
  } catch (err) {
    reportTelemetryError(err, { module: 'warranty_claims', code: 'warranty_claims.sla_badge_settings_load_failed' })
    logger.warn('Could not load SLA settings for claim badges', { err })
    return
  } finally {
    clearTimeout(timer)
  }
  if (!policies) return
  for (const { row, organizationId, due } of active) {
    const policy = policies.byOrganization.get(organizationId) ?? policies.defaults
    row.slaAtRiskAt = slaAtRiskAt(due, policy).toISOString()
  }
}
