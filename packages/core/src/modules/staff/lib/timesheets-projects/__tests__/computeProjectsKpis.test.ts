import type { EntityManager } from '@mikro-orm/postgresql'
import { computePmProjectsKpis, computeCollabProjectsKpis } from '../computeProjectsKpis'
import { deltaPct, minutesToHours } from '../kpiMath'

describe('deltaPct', () => {
  it('returns null when previous is zero', () => {
    expect(deltaPct(50, 0)).toBeNull()
  })

  it('returns null when previous is negative (no division)', () => {
    expect(deltaPct(50, -5)).toBeNull()
  })

  it('returns positive percentage for growth', () => {
    expect(deltaPct(120, 100)).toBe(20)
  })

  it('returns negative percentage for shrinkage', () => {
    expect(deltaPct(80, 100)).toBe(-20)
  })

  it('rounds to 1 decimal', () => {
    expect(deltaPct(113, 100)).toBe(13)
    expect(deltaPct(113.5, 100)).toBe(13.5)
  })

  it('returns 0 for equal values', () => {
    expect(deltaPct(100, 100)).toBe(0)
  })
})

describe('minutesToHours', () => {
  it('converts minutes to hours with 1 decimal', () => {
    expect(minutesToHours(60)).toBe(1)
    expect(minutesToHours(90)).toBe(1.5)
    expect(minutesToHours(105)).toBe(1.8)
  })

  it('returns 0 for zero minutes', () => {
    expect(minutesToHours(0)).toBe(0)
  })

  it('handles large values', () => {
    expect(minutesToHours(600)).toBe(10)
    expect(minutesToHours(1260)).toBe(21)
  })
})

it('aggregates project totals in SQL and applies inclusive assignment dates for both roles', async () => {
  const execute = jest.fn(async (sql: string, params: string[]) => {
    if (!sql.includes('FROM staff_time_projects p')) return []
    expect(sql).toContain('p.tenant_id = ? AND p.organization_id = ? AND p.deleted_at IS NULL')
    if (!sql.includes('EXISTS')) return [{ total: '17', active: '8', on_hold: '3', completed: '6' }]
    expect(params).toEqual(['tenant', 'org', 'member', '2026-03-01', '2026-02-27'])
    expect(sql).toContain('m.assigned_end_date >= ?::date')
    return [{ total: '4', active: '3' }]
  })
  const em = { fork: () => em, getConnection: () => ({ execute }) } as unknown as EntityManager
  const scope = { tenantId: 'tenant', organizationId: 'org', em, now: new Date('2026-03-01'), assignmentGraceDays: 2 }
  const pm = await computePmProjectsKpis({ ...scope, callerStaffMemberId: 'member' })
  expect(pm.totals).toEqual({ total: 17, active: 8, onHold: 3, completed: 6 })
  expect(pm.assignedToMe).toEqual({ total: 4, active: 3 })
  const collab = await computeCollabProjectsKpis({ ...scope, staffMemberId: 'member' })
  expect(collab.myProjects).toEqual(pm.assignedToMe)
})
