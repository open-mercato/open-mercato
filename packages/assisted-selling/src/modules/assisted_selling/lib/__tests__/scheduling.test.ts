import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { stableScheduleUuidV5 } from '@open-mercato/shared/lib/retention/schedule'
import {
  ASSISTED_SELLING_IDLE_CLOSE_QUEUE,
  ASSISTED_SELLING_RETENTION_QUEUE,
  idleCloseScheduleId,
  registerAssistedSellingSchedules,
  retentionScheduleId,
} from '../scheduling'
import { metadata as idleCloseWorker } from '../../workers/idle-close.worker'
import { metadata as retentionWorker } from '../../workers/retention.worker'

const scope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const otherOrganization = '33333333-3333-4333-8333-333333333333'

function schedulerContainer(register: jest.Mock, hasScheduler = true) {
  return {
    hasRegistration: (name: string) => name === 'schedulerService' && hasScheduler,
    resolve: (name: string) => {
      if (name === 'schedulerService') return { ensureModuleSchedule: register }
      throw new Error(`[internal] unexpected dependency ${name}`)
    },
  } as unknown as AppContainer
}

afterEach(() => jest.useRealTimers())

describe('registerAssistedSellingSchedules', () => {
  it('registers the idle-close interval and the retention cron for the organization', async () => {
    const register = jest.fn(async () => undefined)
    await expect(registerAssistedSellingSchedules(schedulerContainer(register), scope)).resolves.toBe(true)

    expect(register.mock.calls).toEqual([
      [expect.objectContaining({
        id: idleCloseScheduleId(scope.organizationId),
        scopeType: 'organization',
        ...scope,
        scheduleType: 'interval',
        scheduleValue: '3600s',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: 'assisted_selling.idle_close',
        targetPayload: { scope },
        sourceType: 'module',
        sourceModule: 'assisted_selling',
        isEnabled: true,
      })],
      [expect.objectContaining({
        id: retentionScheduleId(scope.organizationId),
        scheduleType: 'cron',
        scheduleValue: '0 4 * * *',
        timezone: 'UTC',
        targetQueue: 'assisted_selling.retention',
        targetPayload: { scope },
        sourceModule: 'assisted_selling',
      })],
    ])
  })

  it('derives stable v5-shaped ids per organization', () => {
    expect(idleCloseScheduleId(scope.organizationId)).toBe(stableScheduleUuidV5(`assisted_selling:idle-close:${scope.organizationId}`))
    expect(retentionScheduleId(scope.organizationId)).toBe(stableScheduleUuidV5(`assisted_selling:retention:${scope.organizationId}`))
    expect(idleCloseScheduleId(scope.organizationId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(idleCloseScheduleId(otherOrganization)).not.toBe(idleCloseScheduleId(scope.organizationId))
    expect(retentionScheduleId(scope.organizationId)).not.toBe(idleCloseScheduleId(scope.organizationId))
  })

  it('targets the queues of the two workers', () => {
    expect(idleCloseWorker.queue).toBe(ASSISTED_SELLING_IDLE_CLOSE_QUEUE)
    expect(retentionWorker.queue).toBe(ASSISTED_SELLING_RETENTION_QUEUE)
  })

  it('returns false without the scheduler module or a container', async () => {
    const register = jest.fn()
    await expect(registerAssistedSellingSchedules(schedulerContainer(register, false), scope)).resolves.toBe(false)
    await expect(registerAssistedSellingSchedules(undefined, scope)).resolves.toBe(false)
    expect(register).not.toHaveBeenCalled()
  })

  it('retries a registration without a caller transaction and succeeds on a later attempt', async () => {
    jest.useFakeTimers()
    const register = jest.fn().mockRejectedValueOnce(new Error('redis blip')).mockResolvedValue(undefined)
    const pending = registerAssistedSellingSchedules(schedulerContainer(register), scope)
    await jest.advanceTimersByTimeAsync(250)
    await expect(pending).resolves.toBe(true)
    expect(register).toHaveBeenCalledTimes(3)
  })

  it('still registers the second schedule when the first keeps failing, then throws an AggregateError', async () => {
    jest.useFakeTimers()
    const failure = new Error('scheduler down')
    const register = jest.fn(async (registration: { targetQueue: string }) => {
      if (registration.targetQueue === ASSISTED_SELLING_IDLE_CLOSE_QUEUE) throw failure
    })
    const pending = registerAssistedSellingSchedules(schedulerContainer(register), scope).catch((error: unknown) => error)
    await jest.advanceTimersByTimeAsync(1250)
    const error = await pending
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toEqual([failure])
    expect(register).toHaveBeenCalledTimes(4)
  })

  it('tries once inside a caller transaction and passes the transaction options through', async () => {
    const failure = new Error('scheduler down')
    const register = jest.fn().mockRejectedValue(failure)
    const options = { em: {}, afterCommit: jest.fn() }
    const error = await registerAssistedSellingSchedules(schedulerContainer(register), scope, options).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AggregateError)
    expect(register).toHaveBeenCalledTimes(2)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ targetQueue: ASSISTED_SELLING_IDLE_CLOSE_QUEUE }), options)
  })
})
