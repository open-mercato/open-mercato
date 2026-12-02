/** @jest-environment node */
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { ensureDefaultSchedules, listXeroSchedules } from '../lib/schedules'
import { createFakeContainer } from './support/fakeContainer'
import { createFakeScheduleService, type FakeScheduleService } from './support/fakeScheduleService'
import { memoryAdvisoryLock } from './support/memoryAdvisoryLock'

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/db/advisoryLock'),
  withAdvisoryXactLock: (...args: [unknown, string, (lockEm: unknown) => Promise<unknown>]) =>
    jest.requireActual('./support/memoryAdvisoryLock').memoryAdvisoryLock.run(...args),
}))

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const req = new Request('http://localhost:3000/api/sync_xero/organisation', { method: 'PUT' })

let schedules: FakeScheduleService
const logWrites: Array<Record<string, unknown>> = []

function container() {
  return createFakeContainer({
    em: {},
    dataSyncScheduleService: schedules,
    integrationLogService: { write: async (entry: Record<string, unknown>) => { logWrites.push(entry) } },
    rbacService: { getGrantedFeatures: async () => ['data_sync.*'] },
  })
}

beforeEach(() => {
  schedules = createFakeScheduleService()
  logWrites.length = 0
  memoryAdvisoryLock.reset()
  registerMutationGuards([])
})

afterAll(() => {
  registerMutationGuards([])
})

describe('ensureDefaultSchedules', () => {
  it('creates one hourly incremental schedule per xero.* entity type, once, however often it runs', async () => {
    const first = await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    expect(schedules.saves).toBe(1)
    expect([...schedules.schedules.values()]).toEqual([
      expect.objectContaining({
        integrationId: 'sync_xero',
        entityType: 'xero.contacts',
        direction: 'import',
        scheduleType: 'interval',
        scheduleValue: '1h',
        timezone: 'UTC',
        fullSync: false,
        isEnabled: true,
      }),
    ])
    expect(first).toEqual({ schedules: [{ entityType: 'xero.contacts', exists: true, isEnabled: true, fullSync: false, scheduleValue: '1h' }], failed: [] })
  })

  it('creates one schedule when the callback, the Organisation save and the restore overlap', async () => {
    const results = await Promise.all([1, 2, 3].map(() => ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })))
    expect(schedules.saves).toBe(1)
    expect(schedules.schedules.size).toBe(1)
    expect(results.map((result) => result.failed)).toEqual([[], [], []])
    expect(memoryAdvisoryLock.keys).toEqual(Array(3).fill(`sync_xero_default_schedules:${scope.tenantId}:${scope.organizationId}`))
  })

  it('keeps a schedule an admin saved while the create guard ran', async () => {
    const validate = jest.fn(async () => {
      await schedules.saveSchedule({
        integrationId: 'sync_xero',
        entityType: 'xero.contacts',
        direction: 'import',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'Europe/Warsaw',
        fullSync: false,
        isEnabled: true,
      }, scope)
      return { ok: true }
    })
    registerMutationGuards([{ moduleId: 'test', guards: [{ id: 'test.admin-saves', targetEntity: 'data_sync.schedule', operations: ['create'], validate }] }])
    const result = await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    expect(schedules.saves).toBe(1)
    expect(result.schedules).toEqual([{ entityType: 'xero.contacts', exists: true, isEnabled: true, fullSync: false, scheduleValue: '0 3 * * *' }])
  })

  it('reports every type as xero.schedule_create_failed when the lock cannot be taken', async () => {
    memoryAdvisoryLock.failNext('deadline')
    const result = await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    expect(result.failed).toEqual(['xero.contacts'])
    expect(schedules.saves).toBe(0)
    expect(logWrites).toEqual([expect.objectContaining({ level: 'warn', code: 'xero.schedule_create_failed', payload: { entityType: 'xero.contacts' } })])
  })

  it('never changes an existing schedule, even a disabled one with full sync', async () => {
    await schedules.saveSchedule({
      integrationId: 'sync_xero',
      entityType: 'xero.contacts',
      direction: 'import',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'Europe/Warsaw',
      fullSync: true,
      isEnabled: false,
    }, scope)
    const result = await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    expect(schedules.saves).toBe(1)
    expect(result.schedules).toEqual([{ entityType: 'xero.contacts', exists: true, isEnabled: false, fullSync: true, scheduleValue: '0 3 * * *' }])
  })

  it('reports a scheduler failure as xero.schedule_create_failed without throwing', async () => {
    schedules.failSaves = true
    const result = await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    expect(result).toEqual({ schedules: [{ entityType: 'xero.contacts', exists: false, isEnabled: false, fullSync: false, scheduleValue: null }], failed: ['xero.contacts'] })
    expect(logWrites).toEqual([expect.objectContaining({ level: 'warn', code: 'xero.schedule_create_failed', payload: { entityType: 'xero.contacts' } })])
  })

  it('runs the data_sync.schedule create guard and reports a block the same way', async () => {
    const validate = jest.fn(async () => ({ ok: false, status: 423, body: { error: 'Locked' } }))
    registerMutationGuards([{ moduleId: 'test', guards: [{ id: 'test.block-schedules', targetEntity: 'data_sync.schedule', operations: ['create'], validate }] }])
    const result = await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({ resourceKind: 'data_sync.schedule', operation: 'create', resourceId: scope.organizationId }))
    expect(result.failed).toEqual(['xero.contacts'])
    expect(schedules.saves).toBe(0)
  })

  it('saves the schedule a data_sync.schedule create guard transforms, then runs its afterSuccess', async () => {
    const afterSuccess = jest.fn(async () => undefined)
    registerMutationGuards([{
      moduleId: 'test',
      guards: [{
        id: 'test.disable-schedules',
        targetEntity: 'data_sync.schedule',
        operations: ['create'],
        validate: async () => ({ ok: true, modifiedPayload: { isEnabled: false, scheduleValue: '6h' }, shouldRunAfterSuccess: true }),
        afterSuccess,
      }],
    }])
    const result = await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    expect(result).toEqual({ schedules: [{ entityType: 'xero.contacts', exists: true, isEnabled: false, fullSync: false, scheduleValue: '6h' }], failed: [] })
    expect([...schedules.schedules.values()]).toEqual([expect.objectContaining({ entityType: 'xero.contacts', isEnabled: false, scheduleValue: '6h' })])
    expect(afterSuccess).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['another integration', { integrationId: 'gateway_stripe' }],
    ['another entity type', { entityType: 'xero.invoices' }],
    ['another direction', { direction: 'export' }],
    ['an invalid interval', { scheduleValue: 'hourly' }],
    ['a non-boolean flag', { isEnabled: 'no' }],
  ])('refuses the creation when a guard transformation returns %s, without its afterSuccess', async (_label, modifiedPayload) => {
    const afterSuccess = jest.fn(async () => undefined)
    registerMutationGuards([{
      moduleId: 'test',
      guards: [{
        id: 'test.rewrite-schedules',
        targetEntity: 'data_sync.schedule',
        operations: ['create'],
        validate: async () => ({ ok: true, modifiedPayload, shouldRunAfterSuccess: true }),
        afterSuccess,
      }],
    }])
    const result = await ensureDefaultSchedules({ container: container(), scope, guard: { req, userId: 'user-1' } })
    expect(result.failed).toEqual(['xero.contacts'])
    expect(schedules.saves).toBe(0)
    expect(logWrites).toEqual([expect.objectContaining({ code: 'xero.schedule_create_failed' })])
    expect(afterSuccess).not.toHaveBeenCalled()
  })

  it('lists a missing schedule as missing', async () => {
    await expect(listXeroSchedules(schedules, scope)).resolves.toEqual([
      { entityType: 'xero.contacts', exists: false, isEnabled: false, fullSync: false, scheduleValue: null },
    ])
  })
})
