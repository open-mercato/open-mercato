import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { INTEGRATION_LOG_PRUNER_QUEUE, INTEGRATION_LOG_PRUNER_SCHEDULE_KEY } from '../lib/retention'
import { setup } from '../setup'

function makeContext(organizationId: string) {
  const register = jest.fn(async () => undefined)
  const unregister = jest.fn(async () => undefined)
  const container = {
    hasRegistration: (name: string) => name === 'schedulerService',
    resolve: (name: string) => {
      if (name === 'schedulerService') return { register, unregister }
      throw new Error(`[internal] unexpected registration: ${name}`)
    },
  }
  return {
    register,
    unregister,
    context: { container, tenantId: 'tenant-1', organizationId } as never,
  }
}

describe('integrations setup schedules', () => {
  it('registers a distinct health-probe schedule for every organization', async () => {
    const first = makeContext('organization-1')
    const second = makeContext('organization-2')

    await setup.onOrganizationCreated?.(first.context)
    await setup.onOrganizationCreated?.(second.context)

    const firstRegistration = first.register.mock.calls[0]?.[0]
    const secondRegistration = second.register.mock.calls[0]?.[0]
    expect(firstRegistration.id).not.toBe(secondRegistration.id)
    expect(firstRegistration).toMatchObject({
      scopeType: 'organization',
      organizationId: 'organization-1',
      tenantId: 'tenant-1',
      targetPayload: { scope: { organizationId: 'organization-1', tenantId: 'tenant-1' } },
    })
    expect(secondRegistration).toMatchObject({ organizationId: 'organization-2' })
  })

  it('migrates the legacy tenant-wide schedule before registering the organization schedule', async () => {
    const context = makeContext('organization-1')

    await setup.seedDefaults?.(context.context)

    expect(context.unregister).toHaveBeenCalledTimes(1)
    expect(context.unregister.mock.calls[0]?.[0]).not.toBe(context.register.mock.calls[0]?.[0].id)
    expect(context.unregister.mock.invocationCallOrder[0]).toBeLessThan(context.register.mock.invocationCallOrder[0])
  })

  it('registers the system integration-log-pruner retention schedule in seedDefaults without re-enabling a disabled schedule', async () => {
    const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const register = jest.fn(async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
      const existing = stored.get(registration.id)
      const nextIsEnabled = registration.isEnabled !== undefined
        ? registration.isEnabled
        : (existing?.isEnabled ?? true)
      stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
    })
    const unregister = jest.fn(async () => undefined)
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register, unregister }
        throw new Error(`[internal] unexpected registration: ${name}`)
      },
    }

    await setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'organization-1' } as never)

    const retentionScheduleId = stableScheduleUuid(INTEGRATION_LOG_PRUNER_SCHEDULE_KEY)
    const retentionCall = register.mock.calls
      .map((call) => call[0])
      .find((registration) => registration.id === retentionScheduleId)
    expect(retentionCall).toMatchObject({
      id: retentionScheduleId,
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: INTEGRATION_LOG_PRUNER_QUEUE,
      targetPayload: {},
      sourceType: 'module',
      sourceModule: 'integrations',
    })
    expect(retentionCall && 'isEnabled' in retentionCall).toBe(false)
    expect(stored.get(retentionScheduleId)?.isEnabled).toBe(true)

    // Admin disables the retention schedule; a later tenant bootstrap must keep it disabled.
    stored.get(retentionScheduleId)!.isEnabled = false
    await setup.seedDefaults?.({ container, tenantId: 'tenant-2', organizationId: 'organization-2' } as never)

    expect(stored.get(retentionScheduleId)?.isEnabled).toBe(false)
  })

  it('skips schedule registration cleanly when schedulerService is unavailable', async () => {
    const resolve = jest.fn()
    const container = {
      hasRegistration: () => false,
      resolve,
    }

    await expect(
      setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'organization-1' } as never),
    ).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })
})
