import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { PUSH_STUCK_RECLAIM_QUEUE } from '../lib/queue'
import {
  PUSH_NOTIFICATIONS_MODULE_ID,
  PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'
import { setup } from '../setup'

describe('push_notifications setup schedules', () => {
  it('registers reclaim-stuck and system push_notifications:retention-prune schedules and preserves admin-disabled retention schedule', async () => {
    const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const register = jest.fn(async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
      const existing = stored.get(registration.id)
      const nextIsEnabled = registration.isEnabled !== undefined
        ? registration.isEnabled
        : (existing?.isEnabled ?? true)
      stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
    })
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register }
        throw new Error(`[internal] unexpected registration: ${name}`)
      },
    }

    await setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'org-1' } as never)

    const reclaimId = stableScheduleUuid('push_notifications:reclaim-stuck:tenant-1')
    const retentionId = stableScheduleUuid(PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY)

    const reclaimCall = register.mock.calls.find(([arg]) => arg.id === reclaimId)?.[0]
    const retentionCall = register.mock.calls.find(([arg]) => arg.id === retentionId)?.[0]

    expect(reclaimCall).toMatchObject({
      id: reclaimId,
      scopeType: 'tenant',
      tenantId: 'tenant-1',
      targetQueue: PUSH_STUCK_RECLAIM_QUEUE,
      sourceModule: PUSH_NOTIFICATIONS_MODULE_ID,
    })

    expect(retentionCall).toMatchObject({
      id: retentionId,
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: PUSH_NOTIFICATIONS_MODULE_ID },
      sourceType: 'module',
      sourceModule: PUSH_NOTIFICATIONS_MODULE_ID,
    })
    expect(retentionCall && 'isEnabled' in retentionCall).toBe(false)
    expect(stored.get(retentionId)?.isEnabled).toBe(true)

    // Administrator disables retention schedule; re-running seedDefaults for another tenant must keep it disabled.
    stored.get(retentionId)!.isEnabled = false
    await setup.seedDefaults?.({ container, tenantId: 'tenant-2', organizationId: 'org-2' } as never)

    expect(stored.get(retentionId)?.isEnabled).toBe(false)
  })

  it('still registers retention schedule when reclaim-stuck registration throws', async () => {
    const retentionId = stableScheduleUuid(PUSH_NOTIFICATIONS_RETENTION_SCHEDULE_KEY)
    const register = jest.fn(async (registration: { id: string }) => {
      if (registration.id !== retentionId) {
        throw new Error('reclaim register failed')
      }
    })
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: () => ({ register }),
    }

    await expect(
      setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'org-1' } as never),
    ).resolves.toBeUndefined()

    expect(register).toHaveBeenCalledTimes(2)
    expect(register.mock.calls[1]?.[0]).toMatchObject({ id: retentionId })
  })

  it('skips schedule registration cleanly when schedulerService is unavailable', async () => {
    const resolve = jest.fn()
    const container = {
      hasRegistration: () => false,
      resolve,
    }

    await expect(
      setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'org-1' } as never),
    ).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })
})
