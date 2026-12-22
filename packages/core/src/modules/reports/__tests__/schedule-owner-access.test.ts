const canRunReportMock = jest.fn()
const resolveAccessForUserMock = jest.fn()

jest.mock('../lib/report-access', () => ({
  canRunReport: (...args: unknown[]) => canRunReportMock(...args),
  loadScopedReport: jest.fn(),
}))
jest.mock('../lib/access', () => ({
  ...jest.requireActual('../lib/access'),
  resolveAccessForUser: (...args: unknown[]) => resolveAccessForUserMock(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { listOwnSchedules } from '../lib/schedule-owner-list'
import { assertOwnerCanRunOnEnable } from '../commands/schedule'
import { loadScheduleLastRuns } from '../lib/schedule-last-runs'
import {
  describeFailureState,
  describeLastRunOutcome,
  formatScheduleTime,
} from '../backend/reports/schedules/components/schedule-list-format'

const scope = { tenantId: 't1', organizationId: 'o1' }
const accessOf = (userId: string, features: string[] = ['reports.view', 'reports.schedule', 'reports.export']) => ({
  userId,
  ...scope,
  userFeatures: new Set(features),
  roleIds: new Set<string>(),
})

beforeEach(() => {
  canRunReportMock.mockReset()
  resolveAccessForUserMock.mockReset()
})

describe('owner schedule list', () => {
  it('keeps the owner schedules whose report they lost access to and flags those reports', async () => {
    const schedules = [
      { id: 's1', reportId: 'r-visible' },
      { id: 's2', reportId: 'r-lost' },
    ]
    const em = {
      find: jest.fn(async (entity: { name?: string }, where: Record<string, unknown>) => {
        if ('$or' in where) return schedules
        if ('ownerUserId' in where) return []
        return [{ id: 'r-visible' }, { id: 'r-lost' }]
      }),
    }
    canRunReportMock.mockImplementation(async (_em: unknown, report: { id: string }) => report.id === 'r-visible')
    const result = await listOwnSchedules(em as never, { ...scope, deletedAt: null }, accessOf('owner'))
    expect(result.schedules.map((schedule) => schedule.id)).toEqual(['s1', 's2'])
    expect([...result.unavailableReportIds]).toEqual(['r-lost'])
  })

  it('treats a deleted report as unavailable', async () => {
    const em = {
      find: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        if ('$or' in where) return [{ id: 's1', reportId: 'r-gone' }]
        return []
      }),
    }
    const result = await listOwnSchedules(em as never, { ...scope, deletedAt: null }, accessOf('owner'))
    expect(result.schedules).toHaveLength(1)
    expect(result.unavailableReportIds.has('r-gone')).toBe(true)
  })
})

describe('enabling a schedule checks its owner', () => {
  const report = { id: 'r1', ownerUserId: 'author' } as never
  const container = { resolve: jest.fn() }

  it('refuses an admin re-enabling a schedule whose owner cannot run the report (422)', async () => {
    const owner = accessOf('owner')
    resolveAccessForUserMock.mockResolvedValue(owner)
    canRunReportMock.mockImplementation(async (_em: unknown, _report: unknown, access: { userId: string }) => access.userId !== 'owner')
    const error = await assertOwnerCanRunOnEnable(container, {} as never, { ownerUserId: 'owner' }, report, accessOf('admin', ['reports.*']), 'recipient').catch((err) => err)
    expect(error).toBeInstanceOf(CrudHttpError)
    expect(error.status).toBe(422)
    expect(error.body).toMatchObject({ code: 'REPORT_SCHEDULE_OWNER_CANNOT_RUN' })
    expect(resolveAccessForUserMock).toHaveBeenCalledWith(container, {}, 'owner', scope)
  })

  it('lets it through once the owner can run the report again', async () => {
    resolveAccessForUserMock.mockResolvedValue(accessOf('owner'))
    canRunReportMock.mockResolvedValue(true)
    await expect(assertOwnerCanRunOnEnable(container, {} as never, { ownerUserId: 'owner' }, report, accessOf('admin', ['reports.*']), 'recipient')).resolves.toBeUndefined()
  })

  it('uses the caller access when the caller is the owner, and the report owner for legacy rows', async () => {
    canRunReportMock.mockResolvedValue(true)
    await assertOwnerCanRunOnEnable(container, {} as never, { ownerUserId: null }, report, accessOf('author'), 'recipient')
    expect(resolveAccessForUserMock).not.toHaveBeenCalled()
  })

  it('refuses "send as owner" when the owner is no longer a reports admin, and a deleted report', async () => {
    resolveAccessForUserMock.mockResolvedValue(accessOf('owner'))
    canRunReportMock.mockResolvedValue(true)
    await expect(assertOwnerCanRunOnEnable(container, {} as never, { ownerUserId: 'owner' }, report, accessOf('admin', ['reports.*']), 'owner'))
      .rejects.toMatchObject({ status: 422, body: { code: 'REPORT_SCHEDULE_OWNER_NOT_ADMIN' } })
    await expect(assertOwnerCanRunOnEnable(container, {} as never, { ownerUserId: 'owner' }, null, accessOf('admin', ['reports.*']), 'recipient'))
      .rejects.toMatchObject({ status: 422, body: { code: 'REPORT_SCHEDULE_REPORT_MISSING' } })
  })
})

describe('last run of each schedule', () => {
  it('reads the latest execution per schedule in one query and keeps the failure code only for failures', async () => {
    const calls: Array<[string, unknown[]]> = []
    const chain: Record<string, unknown> = {}
    for (const method of ['selectFrom', 'distinctOn', 'select', 'where', 'orderBy']) {
      chain[method] = (...args: unknown[]) => {
        calls.push([method, args])
        return chain
      }
    }
    chain.execute = async () => [
      { schedule_id: 's1', status: 'failed', error_text: 'report_access_denied' },
      { schedule_id: 's2', status: 'completed', error_text: null },
    ]
    const em = { getKysely: () => chain }
    const runs = await loadScheduleLastRuns(em as never, ['s1', 's2'], scope)
    expect(runs.get('s1')).toEqual({ status: 'failed', errorCode: 'report_access_denied' })
    expect(runs.get('s2')).toEqual({ status: 'completed', errorCode: null })
    expect(calls).toEqual(expect.arrayContaining([
      ['distinctOn', ['schedule_id']],
      ['where', ['tenant_id', '=', 't1']],
      ['where', ['organization_id', '=', 'o1']],
      ['where', ['schedule_id', 'in', ['s1', 's2']]],
    ]))
    expect((await loadScheduleLastRuns(em as never, [], scope)).size).toBe(0)
  })
})

describe('schedules list cells', () => {
  const t = ((key: string, fallback?: unknown, params?: Record<string, string>) => {
    const dict: Record<string, string> = { 'reports.notifications.schedule_failed.reasons.report_access_denied': 'the owner can no longer run the report' }
    const template = dict[key] ?? (typeof fallback === 'string' ? fallback : key)
    return template.replace(/\{(\w+)\}/g, (match, name: string) => params?.[name] ?? match)
  }) as never

  it('shows times in the schedule zone and names the zone', () => {
    expect(formatScheduleTime('2026-12-09T05:30:00Z', 'Europe/Warsaw', 'en-GB')).toBe('9 Dec 2026, 06:30 (Europe/Warsaw)')
    expect(formatScheduleTime(null, 'UTC', 'en')).toBeNull()
  })

  it('describes the last outcome and a schedule disabled after failures', () => {
    expect(describeLastRunOutcome({ lastRunStatus: 'completed' }, t)).toBe('Delivered')
    expect(describeLastRunOutcome({ lastRunStatus: 'skipped' }, t)).toBe('Condition not met, not sent')
    expect(describeLastRunOutcome({ lastRunStatus: 'failed', lastErrorCode: 'report_access_denied' }, t)).toBe('Failed: the owner can no longer run the report')
    expect(describeLastRunOutcome({ lastRunStatus: null }, t)).toBeNull()
    expect(describeFailureState({ enabled: false, failureCount: 3 }, t)).toBe('Disabled after 3 failed runs in a row')
    expect(describeFailureState({ enabled: false, failureCount: 1 }, t)).toBe('Disabled after a failed run')
    expect(describeFailureState({ enabled: true, failureCount: 2 }, t)).toBe('2 failed in a row, retrying')
    expect(describeFailureState({ enabled: true, failureCount: 0 }, t)).toBeNull()
  })
})
