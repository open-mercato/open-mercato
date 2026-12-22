import type { EntityManager } from '@mikro-orm/postgresql'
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

const excludedStatuses = new Set<string>(SLA_EXCLUDED_STATUSES)

export async function decorateSlaRiskTimes(
  items: unknown[],
  context: { container: { resolve: (name: string) => unknown }; tenantId: string | null; organizationId: string | null },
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
  const em = (context.container.resolve('em') as EntityManager).fork()
  const policies = await loadSlaPolicies(em, context.tenantId, ids)
  for (const { row, organizationId, due } of active) {
    const policy = policies.byOrganization.get(organizationId) ?? policies.defaults
    row.slaAtRiskAt = slaAtRiskAt(due, policy).toISOString()
  }
}
