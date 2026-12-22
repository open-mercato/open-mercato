import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/postgresql'
import { attachAssigneeOrganizationId } from '../lib/assigneeNames'
import { decorateSlaRiskTimes, loadFilterSlaPolicies } from '../lib/slaPolicies'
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

  it('keeps a Saturday deadline at risk after a switch from 24/7 to business hours', () => {
    const friday = new Date('2026-07-10T17:00:00Z')
    const saturday = new Date('2026-07-11T12:00:00Z')
    const progress = slaProgressPctFromDue(friday, saturday, calendar.slaHours, calendar.businessHours)
    expect(progress).toBeGreaterThanOrEqual(75)
    expect(progress).toBeLessThan(100)
    expect(slaProgressPctFromDue(saturday, saturday, calendar.slaHours, calendar.businessHours)).toBe(100)
    const { from, until } = slaAtRiskDueRange(friday, calendar)
    expect(saturday >= from && saturday < until).toBe(true)
    expect(slaAtRiskAt(saturday, calendar).getTime()).toBeLessThan(friday.getTime())
    const atBreach = { ...calendar, slaAtRiskThresholdPct: 100 }
    expect(slaAtRiskAt(saturday, atBreach)).toEqual(saturday)
    expect(slaAtRiskDueRange(friday, atBreach).until).toEqual(from)
  })

  it('keeps exact thresholds at the last working instant and excludes a 100% threshold', () => {
    const due = new Date('2026-07-14T11:00:00Z')
    expect(slaAtRiskAt(due, calendar)).toEqual(new Date('2026-07-10T17:00:00Z'))
    const range = slaAtRiskDueRange(now, { ...calendar, slaAtRiskThresholdPct: 100 })
    expect(range.from).toEqual(range.until)
  })
})

describe('claim badge settings', () => {
  const tenantId = 'tenant-1'
  const organizationId = 'org-1'
  const active = () => attachAssigneeOrganizationId({
    status: 'submitted',
    submittedAt: '2026-07-09T12:00:00Z',
    slaDueAt: '2026-07-14T10:00:00Z',
    slaAtRiskAt: null,
  }, organizationId)

  it('shares the filter policy for this request only and picks up settings changes on the next read', async () => {
    const find = jest.fn().mockResolvedValueOnce([{ organizationId, ...calendar }])
      .mockResolvedValueOnce([{ organizationId, ...defaults }])
    const em = { find } as unknown as EntityManager
    const context = { tenantId, organizationId, request: new Request('http://localhost'), container: { resolve: () => em } }
    const row = active()
    await loadFilterSlaPolicies(em, context.request, tenantId, [organizationId])
    await decorateSlaRiskTimes([row, active()], context)
    expect(find).toHaveBeenCalledTimes(1)
    expect(row.slaAtRiskAt).toBe(now.toISOString())
    await decorateSlaRiskTimes([row], { ...context, request: new Request('http://localhost') })
    expect(find).toHaveBeenCalledTimes(2)
    expect(row.slaAtRiskAt).toBe('2026-07-14T08:00:00.000Z')
  })

  it.each(['enabled', 'disabled', 'throwing'])('preserves the deadline after failed settings with %s reporting', async (mode) => {
    const failure = new Error('[internal] Settings lookup failed')
    const reporter = jest.fn(() => {
      if (mode === 'throwing') throw new Error('[internal] Reporter unavailable')
    })
    const dispose = mode === 'disabled' ? undefined : registerTelemetryErrorReporter(reporter)
    try {
      const row = active()
      const em = { find: jest.fn().mockRejectedValue(failure) }
      await expect(decorateSlaRiskTimes([row], {
        tenantId, organizationId, container: { resolve: () => em },
      })).resolves.toBeUndefined()
      expect(row).toMatchObject({ slaDueAt: '2026-07-14T10:00:00Z', slaAtRiskAt: null })
      if (mode === 'disabled') expect(reporter).not.toHaveBeenCalled()
      else {
        expect(reporter).toHaveBeenCalledTimes(1)
        expect(reporter).toHaveBeenCalledWith(failure, {
          module: 'warranty_claims', code: 'warranty_claims.sla_badge_settings_load_failed',
        })
      }
    } finally {
      dispose?.()
    }
  })

  it('keeps the original deadline usable while an optional settings request stalls', async () => {
    jest.useFakeTimers()
    try {
      const row = active()
      const em = { find: () => new Promise<never>(() => undefined) }
      const result = decorateSlaRiskTimes([row], { tenantId, organizationId, container: { resolve: () => em } })
      await jest.advanceTimersByTimeAsync(1500)
      await result
      expect(row).toMatchObject({ slaDueAt: '2026-07-14T10:00:00Z', slaAtRiskAt: null })
    } finally {
      jest.useRealTimers()
    }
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
