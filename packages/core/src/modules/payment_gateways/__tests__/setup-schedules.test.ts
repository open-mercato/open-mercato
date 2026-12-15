import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  PAYMENT_GATEWAYS_MODULE_ID,
  PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'
import { setup } from '../setup'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const ORGANIZATION_ID = '20000000-0000-4000-8000-000000000001'

function makeContainer(hasScheduler = true) {
  const register = jest.fn().mockResolvedValue(undefined)
  const resolve = jest.fn((name: string) => {
    if (name !== 'schedulerService') throw new Error(`unexpected registration: ${name}`)
    return { register }
  })
  return {
    register,
    resolve,
    container: {
      hasRegistration: (name: string) => hasScheduler && name === 'schedulerService',
      resolve,
    },
  }
}

describe('payment_gateways setup schedules', () => {
  it('registers both the organization-scoped session prune schedule and the system-scoped operational retention schedule idempotently', async () => {
    const { container, register } = makeContainer()
    const context = { container, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID } as never

    await setup.seedDefaults?.(context)
    await setup.seedDefaults?.(context)

    expect(register).toHaveBeenCalledTimes(4)

    const sessionCalls = register.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((reg) => reg.targetQueue === 'payment-gateway-session-initialization-prune')
    const retentionCalls = register.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((reg) => reg.targetQueue === RETENTION_PRUNE_QUEUE)

    expect(sessionCalls).toHaveLength(2)
    expect(sessionCalls[0].id).toBe(sessionCalls[1].id)
    expect(UUID_RE.test(sessionCalls[0].id as string)).toBe(true)
    expect(sessionCalls[0]).toMatchObject({
      scopeType: 'organization',
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      scheduleType: 'interval',
      scheduleValue: '24h',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: 'payment-gateway-session-initialization-prune',
      targetPayload: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      sourceType: 'module',
      sourceModule: PAYMENT_GATEWAYS_MODULE_ID,
      isEnabled: true,
    })

    expect(retentionCalls).toHaveLength(2)
    expect(retentionCalls[0].id).toBe(stableScheduleUuid(PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY))
    expect(retentionCalls[0].id).toBe(retentionCalls[1].id)
    expect(retentionCalls[0]).toMatchObject({
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: PAYMENT_GATEWAYS_MODULE_ID },
      sourceType: 'module',
      sourceModule: PAYMENT_GATEWAYS_MODULE_ID,
    })
    // Must omit isEnabled so administrator disable toggles are preserved across re-registrations.
    expect('isEnabled' in retentionCalls[0]).toBe(false)
    expect('isEnabled' in retentionCalls[1]).toBe(false)
  })

  it('preserves an administratively disabled operational retention schedule across repeated seedDefaults calls', async () => {
    const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name !== 'schedulerService') throw new Error(`unexpected registration: ${name}`)
        return {
          register: async (reg: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
            const existing = schedules.get(reg.id)
            const isEnabled =
              reg.isEnabled !== undefined ? reg.isEnabled : (existing?.isEnabled ?? true)
            schedules.set(reg.id, { ...reg, isEnabled })
          },
        }
      },
    }

    const retentionScheduleId = stableScheduleUuid(PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY)

    await setup.seedDefaults?.({
      container,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    } as never)
    expect(schedules.get(retentionScheduleId)?.isEnabled).toBe(true)

    schedules.get(retentionScheduleId)!.isEnabled = false

    await setup.seedDefaults?.({
      container,
      tenantId: '10000000-0000-4000-8000-000000000002',
      organizationId: '20000000-0000-4000-8000-000000000002',
    } as never)
    expect(schedules.get(retentionScheduleId)?.isEnabled).toBe(false)
  })

  it('keeps tenant setup working when the optional scheduler is unavailable', async () => {
    const { container, register, resolve } = makeContainer(false)

    await setup.seedDefaults?.({
      container,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    } as never)

    expect(resolve).not.toHaveBeenCalled()
    expect(register).not.toHaveBeenCalled()
  })

  it('registers the session initialization prune schedule when an organization is created later', async () => {
    const { container, register } = makeContainer()

    await setup.onOrganizationCreated?.({
      container,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    } as never)

    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      scopeType: 'organization',
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      targetQueue: 'payment-gateway-session-initialization-prune',
    }))
  })
})
