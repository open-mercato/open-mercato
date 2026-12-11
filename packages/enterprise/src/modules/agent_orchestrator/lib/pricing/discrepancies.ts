import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentPricingDiscrepancy } from '../../data/entities'
import type { PricingDiscrepancyStatus } from '../../data/validators'

export const pricingDiscrepancySchema = z.object({
  id: z.string(),
  provider: z.string(),
  model: z.string(),
  meter: z.string(),
  primarySource: z.string(),
  primaryValue: z.string(),
  checkSource: z.string(),
  checkValue: z.string(),
  diffPct: z.number(),
  status: z.string(),
  detectedAt: z.string(),
  resolvedBy: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  updatedAt: z.string(),
})

export type PricingDiscrepancyView = z.infer<typeof pricingDiscrepancySchema>

export function toDiscrepancyView(row: AgentPricingDiscrepancy): PricingDiscrepancyView {
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    meter: row.meter,
    primarySource: row.primarySource,
    primaryValue: row.primaryValue,
    checkSource: row.checkSource,
    checkValue: row.checkValue,
    diffPct: row.diffPct,
    status: row.status,
    detectedAt: row.detectedAt.toISOString(),
    resolvedBy: row.resolvedBy ?? null,
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}

export async function listPricingDiscrepancies(
  em: EntityManager,
  query: { status: PricingDiscrepancyStatus | 'all'; q?: string; limit: number },
): Promise<{ items: PricingDiscrepancyView[]; total: number; openCount: number }> {
  const filter: Record<string, unknown> = {}
  if (query.status !== 'all') filter.status = query.status
  if (query.q) {
    const needle = `%${escapeLike(query.q)}%`
    filter.$or = [{ model: { $ilike: needle } }, { provider: { $ilike: needle } }]
  }
  const [rows, total] = await Promise.all([
    findWithDecryption(
      em,
      AgentPricingDiscrepancy,
      filter,
      { orderBy: { detectedAt: 'desc', diffPct: 'desc' }, limit: query.limit },
      { tenantId: null, organizationId: null },
    ),
    em.count(AgentPricingDiscrepancy, filter),
  ])
  const openCount = query.status === 'open' && !query.q ? total : await em.count(AgentPricingDiscrepancy, { status: 'open' })
  return { items: rows.map(toDiscrepancyView), total, openCount }
}
