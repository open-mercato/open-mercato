import { slaAtRiskDueRange, type SlaPolicy } from './businessHours'

export const SLA_EXCLUDED_STATUSES = ['resolved', 'closed', 'rejected', 'cancelled', 'draft'] as const
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export type SlaPolicies = {
  defaults: SlaPolicy
  byOrganization: Map<string, SlaPolicy>
}

// Keep the predicate on the indexed deadline instead of materializing a
// capped set of IDs. A multi-organization desk can span different calendars.
export function slaRiskWindows(policies: SlaPolicies, now: Date) {
  return [
    ...Array.from(policies.byOrganization, ([organizationId, policy]) => ({
      organizationId,
      ...slaAtRiskDueRange(now, policy),
    })),
    { organizationId: null, ...slaAtRiskDueRange(now, policies.defaults) },
  ]
}

export function buildSlaRiskFilter(policies: SlaPolicies, now: Date, attentionOnly: boolean) {
  const configuredIds = [...policies.byOrganization.keys()]
  const branches: Record<string, unknown>[] = slaRiskWindows(policies, now).map(({ organizationId, from, until }) => ({
    ...(organizationId
      ? { organization_id: { $eq: organizationId } }
      : configuredIds.length ? { organization_id: { $nin: configuredIds } } : {}),
    sla_due_at: { $gte: from, $lt: until },
    sla_paused_at: { $exists: false },
    submitted_at: { $exists: true },
    status: { $nin: [...SLA_EXCLUDED_STATUSES] },
  }))
  if (attentionOnly) {
    branches.push(
      { awaiting_staff_reply: { $eq: true } },
      {
        sla_due_at: { $lte: now },
        sla_paused_at: { $exists: false },
        submitted_at: { $exists: true },
        status: { $nin: [...SLA_EXCLUDED_STATUSES] },
      },
    )
  }
  return { $or: branches }
}

function parseIsoDateBoundary(value: string, boundary: 'start' | 'end'): Date | null {
  if (!ISO_DATE_PATTERN.test(value)) return null
  const suffix = boundary === 'start' ? 'T00:00:00.000Z' : 'T23:59:59.999Z'
  const parsed = new Date(`${value}${suffix}`)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toISOString().slice(0, 10) === value ? parsed : null
}

export function buildDateRangeFilter(
  from: string | undefined,
  to: string | undefined,
): Record<string, Date> | null {
  const range: Record<string, Date> = {}
  const fromDate = from ? parseIsoDateBoundary(from, 'start') : null
  const toDate = to ? parseIsoDateBoundary(to, 'end') : null
  if (fromDate) range.$gte = fromDate
  if (toDate) range.$lte = toDate
  return Object.keys(range).length ? range : null
}
