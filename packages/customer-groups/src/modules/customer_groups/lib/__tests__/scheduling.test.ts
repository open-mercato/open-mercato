const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import { CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE } from '../queues'
import {
  EXPIRE_APPROVALS_SCHEDULE_VALUE,
  expireApprovalsScheduleId,
  registerCustomerGroupsSchedules,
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

describe('registerCustomerGroupsSchedules', () => {
  it('registers the hourly tenant-scoped expire-approvals schedule', async () => {
    const { container, register } = containerWithScheduler()

    await registerCustomerGroupsSchedules(container, { tenantId: TENANT_ID, organizationId: 'ignored' })

    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]).toHaveLength(1)
    expect(register.mock.calls[0][0]).toMatchObject({
      id: expireApprovalsScheduleId(TENANT_ID),
      name: 'Customer purchase approval expiry sweep',
      scopeType: 'tenant',
      tenantId: TENANT_ID,
      scheduleType: 'interval',
      scheduleValue: '3600s',
      targetType: 'queue',
      targetQueue: CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE,
      targetPayload: { scope: { tenantId: TENANT_ID } },
      sourceType: 'module',
      sourceModule: 'customer_groups',
      isEnabled: true,
    })
    expect(register.mock.calls[0][0]).not.toHaveProperty('organizationId')
    expect(EXPIRE_APPROVALS_SCHEDULE_VALUE).toBe('3600s')
  })

  it('passes transaction options through to the scheduler', async () => {
    const { container, register } = containerWithScheduler()
    const options = { em: {}, afterCommit: jest.fn() }

    await registerCustomerGroupsSchedules(container, { tenantId: TENANT_ID }, options)

    expect(register.mock.calls[0][1]).toBe(options)
  })

  it('is a no-op without a container or without the scheduler module', async () => {
    await expect(registerCustomerGroupsSchedules(undefined, { tenantId: TENANT_ID })).resolves.toBeUndefined()
    const resolve = jest.fn()
    await registerCustomerGroupsSchedules({ hasRegistration: () => false, resolve }, { tenantId: TENANT_ID })
    await registerCustomerGroupsSchedules({ resolve }, { tenantId: TENANT_ID })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('derives a stable per-tenant schedule id so re-registration upserts', () => {
    expect(expireApprovalsScheduleId(TENANT_ID)).toBe(expireApprovalsScheduleId(TENANT_ID))
    expect(expireApprovalsScheduleId(TENANT_ID)).not.toBe(expireApprovalsScheduleId(OTHER_TENANT_ID))
    expect(stableScheduleUuid('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })
})

describe('setup.seedDefaults', () => {
  type SeedInput = Parameters<NonNullable<typeof setup.seedDefaults>>[0]

  it('registers the schedules of a new tenant', async () => {
    const { container, register } = containerWithScheduler()

    await setup.seedDefaults!({ container, tenantId: TENANT_ID, organizationId: 'org' } as unknown as SeedInput)

    expect(register).toHaveBeenCalledWith(expect.objectContaining({ id: expireApprovalsScheduleId(TENANT_ID) }))
  })

  it('reports a failed registration without failing tenant setup', async () => {
    const { container, register } = containerWithScheduler()
    register.mockRejectedValueOnce(new Error('scheduler down'))

    await expect(setup.seedDefaults!({ container, tenantId: TENANT_ID, organizationId: 'org' } as unknown as SeedInput)).resolves.toBeUndefined()
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'customer_groups.schedules.register_failed' }))
  })
})
