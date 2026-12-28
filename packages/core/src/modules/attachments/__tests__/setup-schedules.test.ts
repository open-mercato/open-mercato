import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  ATTACHMENTS_MODULE_ID,
  ATTACHMENTS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'
import { setup } from '../setup'

jest.mock('../lib/partitions', () => ({
  ensureDefaultPartitions: jest.fn(async () => undefined),
}))

jest.mock('../lib/access-protection', () => ({
  syncAttachmentAccessProtection: jest.fn(async () => undefined),
}))

describe('attachments setup schedules', () => {
  it('registers the system attachments:retention-prune schedule in seedDefaults and preserves an admin-disabled schedule', async () => {
    const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const register = jest.fn(
      async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
        const existing = stored.get(registration.id)
        const nextIsEnabled =
          registration.isEnabled !== undefined
            ? registration.isEnabled
            : (existing?.isEnabled ?? true)
        stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
      },
    )
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register }
        throw new Error(`[internal] unexpected registration: ${name}`)
      },
    }

    await setup.seedDefaults?.({
      em: {} as never,
      container,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    } as never)

    const scheduleId = stableScheduleUuid(ATTACHMENTS_RETENTION_SCHEDULE_KEY)
    const call = register.mock.calls[0]?.[0]
    expect(call).toMatchObject({
      id: scheduleId,
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: ATTACHMENTS_MODULE_ID },
      sourceType: 'module',
      sourceModule: ATTACHMENTS_MODULE_ID,
    })
    expect(call && 'isEnabled' in call).toBe(false)
    expect(stored.get(scheduleId)?.isEnabled).toBe(true)

    // Administrator disables schedule; re-running seedDefaults for another tenant must keep it disabled.
    stored.get(scheduleId)!.isEnabled = false
    await setup.seedDefaults?.({
      em: {} as never,
      container,
      tenantId: 'tenant-2',
      organizationId: 'org-2',
    } as never)

    expect(stored.get(scheduleId)?.isEnabled).toBe(false)
  })

  it('skips schedule registration cleanly when schedulerService is unavailable', async () => {
    const resolve = jest.fn()
    const container = {
      hasRegistration: () => false,
      resolve,
    }

    await expect(
      setup.seedDefaults?.({
        em: {} as never,
        container,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      } as never),
    ).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })
})
