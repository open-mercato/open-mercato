/** @jest-environment node */
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import { z } from 'zod'
import { AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE, AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE } from '../queues'
import {
  AVAILABILITY_SWEEP_SCHEDULES,
  availabilityScheduleId,
  registerAvailabilityReservationSweeperSchedules,
  stableScheduleUuid,
} from '../scheduling'
import setup from '../../setup'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-999999999999'

function containerWithScheduler() {
  const register = jest.fn(async (_registration: Record<string, unknown>, _options?: unknown) => {})
  const container = {
    hasRegistration: (name: string) => name === 'schedulerService',
    resolve: jest.fn(() => ({ register })),
  }
  return { container, register }
}

describe('registerAvailabilityReservationSweeperSchedules', () => {
  it('registers the one-minute expiry and the hourly drift schedules, tenant-scoped', async () => {
    const { container, register } = containerWithScheduler()

    await registerAvailabilityReservationSweeperSchedules(container, { tenantId: TENANT_ID, organizationId: 'ignored' })

    expect(register).toHaveBeenCalledTimes(2)
    const common = {
      scopeType: 'tenant',
      tenantId: TENANT_ID,
      scheduleType: 'interval',
      timezone: 'UTC',
      targetType: 'queue',
      targetPayload: { scope: { tenantId: TENANT_ID } },
      sourceType: 'module',
      sourceModule: 'availability',
      isEnabled: true,
    }
    expect(register.mock.calls[0]).toHaveLength(1)
    expect(register.mock.calls[0][0]).toMatchObject({
      ...common,
      id: availabilityScheduleId('expire-reservations', TENANT_ID),
      scheduleValue: '60s',
      targetQueue: AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE,
    })
    expect(register.mock.calls[1][0]).toMatchObject({
      ...common,
      id: availabilityScheduleId('reconcile-reservations', TENANT_ID),
      scheduleValue: '3600s',
      targetQueue: AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE,
    })
    for (const [registration] of register.mock.calls) {
      expect(registration).not.toHaveProperty('organizationId')
    }
  })

  it('passes the transaction options through to the scheduler', async () => {
    const { container, register } = containerWithScheduler()
    const options = { em: {}, afterCommit: jest.fn() }

    await registerAvailabilityReservationSweeperSchedules(container, { tenantId: TENANT_ID }, options)

    expect(register.mock.calls.map((call) => call[1])).toEqual([options, options])
  })

  it('is a no-op without a container or without the scheduler module', async () => {
    await expect(registerAvailabilityReservationSweeperSchedules(undefined, { tenantId: TENANT_ID })).resolves.toBeUndefined()
    const resolve = jest.fn()
    await registerAvailabilityReservationSweeperSchedules({ hasRegistration: () => false, resolve }, { tenantId: TENANT_ID })
    await registerAvailabilityReservationSweeperSchedules({ resolve }, { tenantId: TENANT_ID })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('derives stable, distinct schedule ids per tenant and job that pass the scheduler id validator (z.guid)', () => {
    const ids = AVAILABILITY_SWEEP_SCHEDULES.flatMap((schedule) => [
      availabilityScheduleId(schedule.key, TENANT_ID),
      availabilityScheduleId(schedule.key, OTHER_TENANT_ID),
    ])
    expect(new Set(ids).size).toBe(4)
    for (const id of ids) expect(z.guid().safeParse(id).success).toBe(true)
    expect(availabilityScheduleId('expire-reservations', TENANT_ID)).toBe(
      stableScheduleUuid(`availability:expire-reservations:${TENANT_ID}`),
    )
    expect(availabilityScheduleId('expire-reservations', TENANT_ID)).toBe(availabilityScheduleId('expire-reservations', TENANT_ID))
  })
})

describe('setup.seedDefaults', () => {
  type SeedInput = Parameters<NonNullable<typeof setup.seedDefaults>>[0]

  it('registers both schedules of a new tenant and keeps the role features', async () => {
    const { container, register } = containerWithScheduler()

    await setup.seedDefaults?.({ container, tenantId: TENANT_ID, organizationId: 'org-1' } as unknown as SeedInput)

    expect(register).toHaveBeenCalledTimes(2)
    expect(setup.defaultRoleFeatures).toEqual({ admin: ['availability.*'], employee: ['availability.policies.view'] })
  })

  it('logs and reports a scheduler failure without failing tenant setup', async () => {
    const { container, register } = containerWithScheduler()
    const failure = new Error('[internal] scheduler down')
    register.mockRejectedValueOnce(failure)
    mockReportError.mockClear()

    await expect(
      setup.seedDefaults?.({ container, tenantId: TENANT_ID, organizationId: 'org-1' } as unknown as SeedInput),
    ).resolves.toBeUndefined()

    expect(mockReportError).toHaveBeenCalledWith(failure, expect.objectContaining({ code: 'availability.schedules.register_failed' }))
  })
})
