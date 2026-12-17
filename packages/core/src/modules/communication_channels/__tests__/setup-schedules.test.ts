import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  COMMUNICATION_CHANNELS_MODULE_ID,
  COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'
import { setup } from '../setup'

describe('communication_channels setup schedules', () => {
  it.each(['seedDefaults', 'onOrganizationCreated'] as const)('registers all organization schedules through %s', async hook => {
    const register = jest.fn(async () => undefined)
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register }
        throw new Error(`[internal] unexpected registration: ${name}`)
      },
    }

    await setup[hook]?.({
      container,
      tenantId: 'tenant-1',
      organizationId: 'organization-2',
    } as never)

    expect(register).toHaveBeenCalledTimes(hook === 'seedDefaults' ? 4 : 3)
    expect(register.mock.calls.map(([registration]) => registration)).toEqual(expect.arrayContaining([
      expect.objectContaining({ organizationId: 'organization-2', targetQueue: 'communication-channels-poll-tick' }),
      expect.objectContaining({ organizationId: 'organization-2', targetQueue: 'communication-channels-gmail-renew-watch' }),
      expect.objectContaining({ organizationId: 'organization-2', targetQueue: 'communication-channels-push-renew-watch' }),
    ]))
  })

  it('registers the system communication_channels:retention-prune schedule in seedDefaults and preserves an admin-disabled schedule', async () => {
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

    await setup.seedDefaults?.({
      container,
      tenantId: 'tenant-1',
      organizationId: 'organization-1',
    } as never)

    const scheduleId = stableScheduleUuid(COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY)
    const retentionCall = register.mock.calls
      .map(([registration]) => registration)
      .find((registration) => registration.id === scheduleId)

    expect(retentionCall).toMatchObject({
      id: scheduleId,
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: COMMUNICATION_CHANNELS_MODULE_ID },
      sourceType: 'module',
      sourceModule: COMMUNICATION_CHANNELS_MODULE_ID,
    })
    expect(retentionCall && 'isEnabled' in retentionCall).toBe(false)
    expect(stored.get(scheduleId)?.isEnabled).toBe(true)

    // Administrator disables retention schedule; re-running seedDefaults for another tenant must keep it disabled.
    stored.get(scheduleId)!.isEnabled = false
    await setup.seedDefaults?.({
      container,
      tenantId: 'tenant-2',
      organizationId: 'organization-2',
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
        container,
        tenantId: 'tenant-1',
        organizationId: 'organization-1',
      } as never),
    ).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })
})
