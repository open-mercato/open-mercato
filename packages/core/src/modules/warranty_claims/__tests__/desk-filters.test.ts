import { buildDateRangeFilter, buildSlaRiskFilter, SLA_EXCLUDED_STATUSES } from '../lib/deskFilters'
import { slaAtRiskAt, slaAtRiskDueRange, slaProgressPctFromDue, type SlaPolicy } from '../lib/businessHours'

const shift = [{ start: '09:00', end: '17:00' }]
const defaults = { slaHours: 8, slaAtRiskThresholdPct: 75 }
const calendar: SlaPolicy = {
  ...defaults,
  businessHours: {
    timezone: 'UTC',
    week: { fri: shift, mon: shift, tue: shift },
    holidays: ['2026-07-13'],
  },
}
const now = new Date('2026-07-10T16:00:00Z')
const policies = { defaults, byOrganization: new Map([['org-1', calendar]]) }

describe('SLA desk and stats predicates', () => {
  it('uses the scoped deadline range before pagination and excludes paused and terminal claims', () => {
    const { $or } = buildSlaRiskFilter(policies, now, false)
    const active = {
      sla_paused_at: { $exists: false },
      submitted_at: { $exists: true },
      status: { $nin: [...SLA_EXCLUDED_STATUSES] },
    }
    expect($or).toEqual([
      {
        ...active,
        organization_id: { $eq: 'org-1' },
        sla_due_at: { $gte: new Date('2026-07-10T16:00:00.001Z'), $lt: new Date('2026-07-14T10:00:00.001Z') },
      },
      {
        ...active,
        organization_id: { $nin: ['org-1'] },
        sla_due_at: { $gte: new Date('2026-07-10T16:00:00.001Z'), $lt: new Date('2026-07-10T18:00:00.001Z') },
      },
    ])
  })

  it('includes customer replies and overdue claims in the attention queue only', () => {
    const { $or } = buildSlaRiskFilter(policies, now, true)
    expect($or).toContainEqual({ awaiting_staff_reply: { $eq: true } })
    expect($or).toContainEqual(expect.objectContaining({ sla_due_at: { $lte: now }, sla_paused_at: { $exists: false } }))
  })

  it('agrees with the sweep and indicator across a weekend, a holiday and a shifted deadline', () => {
    const due = new Date('2026-07-14T10:00:00Z')
    expect(slaAtRiskAt(due, calendar)).toEqual(now)
    for (const instant of [new Date(now.getTime() - 1), now, new Date('2026-07-12T10:00:00Z'), new Date(due.getTime() - 1), due]) {
      const progress = slaProgressPctFromDue(instant, due, calendar.slaHours, calendar.businessHours)
      const risk = progress >= calendar.slaAtRiskThresholdPct && progress < 100
      const range = slaAtRiskDueRange(instant, calendar)
      expect(due >= range.from && due < range.until).toBe(risk)
      expect(instant >= slaAtRiskAt(due, calendar) && instant < due).toBe(risk)
    }
  })

  it('keeps exact thresholds at the last working instant and excludes a 100% threshold', () => {
    const due = new Date('2026-07-14T11:00:00Z')
    expect(slaAtRiskAt(due, calendar)).toEqual(new Date('2026-07-10T17:00:00Z'))
    const range = slaAtRiskDueRange(now, { ...calendar, slaAtRiskThresholdPct: 100 })
    expect(range.from).toEqual(range.until)
  })
})

describe('buildDateRangeFilter', () => {
  it('builds inclusive UTC day boundaries', () => {
    const range = buildDateRangeFilter('2026-07-01', '2026-07-10')
    expect(range).toEqual({
      $gte: new Date('2026-07-01T00:00:00.000Z'),
      $lte: new Date('2026-07-10T23:59:59.999Z'),
    })
  })

  it('supports open-ended ranges', () => {
    expect(buildDateRangeFilter('2026-07-01', undefined)).toEqual({ $gte: new Date('2026-07-01T00:00:00.000Z') })
    expect(buildDateRangeFilter(undefined, '2026-07-10')).toEqual({ $lte: new Date('2026-07-10T23:59:59.999Z') })
  })

  it('returns null when both bounds are missing or invalid', () => {
    expect(buildDateRangeFilter(undefined, undefined)).toBeNull()
    expect(buildDateRangeFilter('2026-02-30', undefined)).toBeNull()
    expect(buildDateRangeFilter('not-a-date', undefined)).toBeNull()
  })
})
