import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { TYPE_REGISTRY_SYNC_EVENT } from '../events'
import {
  NOTIFICATIONS_MODULE_ID,
  NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'
import { setup } from '../setup'

describe('notifications setup schedules', () => {
  it('registers the system notifications:retention-prune schedule in seedDefaults, preserves an admin-disabled schedule, and still emits type_registry.sync', async () => {
    const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const register = jest.fn(async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
      const existing = stored.get(registration.id)
      const nextIsEnabled = registration.isEnabled !== undefined
        ? registration.isEnabled
        : (existing?.isEnabled ?? true)
      stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
    })
    const emit = jest.fn(async () => undefined)
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register }
        if (name === 'eventBus') return { emit }
        throw new Error(`[internal] unexpected registration: ${name}`)
      },
    }

    await setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'org-1' } as never)

    const scheduleId = stableScheduleUuid(NOTIFICATIONS_RETENTION_SCHEDULE_KEY)
    const call = register.mock.calls[0]?.[0]
    expect(call).toMatchObject({
      id: scheduleId,
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: NOTIFICATIONS_MODULE_ID },
      sourceType: 'module',
      sourceModule: NOTIFICATIONS_MODULE_ID,
    })
    expect(call && 'isEnabled' in call).toBe(false)
    expect(stored.get(scheduleId)?.isEnabled).toBe(true)
    expect(emit).toHaveBeenCalledWith(
      TYPE_REGISTRY_SYNC_EVENT,
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      { tenantId: 'tenant-1', organizationId: 'org-1', persistent: true },
    )

    // Administrator disables schedule; re-running seedDefaults for another tenant must keep it disabled.
    stored.get(scheduleId)!.isEnabled = false
    await setup.seedDefaults?.({ container, tenantId: 'tenant-2', organizationId: 'org-2' } as never)

    expect(stored.get(scheduleId)?.isEnabled).toBe(false)
    expect(emit).toHaveBeenCalledTimes(2)
  })

  it('skips schedule registration cleanly when schedulerService is unavailable', async () => {
    const emit = jest.fn(async () => undefined)
    const resolve = jest.fn((name: string) => {
      if (name === 'eventBus') return { emit }
      throw new Error(`[internal] unexpected registration: ${name}`)
    })
    const container = {
      hasRegistration: () => false,
      resolve,
    }

    await expect(
      setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'org-1' } as never),
    ).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalledWith('schedulerService')
    expect(emit).toHaveBeenCalledTimes(1)
  })
})
