/** @jest-environment node */

import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { SYNC_EXCEL_MODULE_ID, SYNC_EXCEL_RETENTION_SCHEDULE_KEY } from '../lib/retention'
import { setup } from '../setup'

describe('sync_excel setup schedules', () => {
  it('registers sync_excel:retention-prune in seedDefaults and preserves an admin-disabled schedule', async () => {
    const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const register = jest.fn(async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
      const existing = stored.get(registration.id)
      const nextIsEnabled = registration.isEnabled !== undefined
        ? registration.isEnabled
        : (existing?.isEnabled ?? true)
      stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
    })
    const saveCredentials = jest.fn(async () => undefined)
    const upsertState = jest.fn(async () => undefined)

    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'integrationCredentialsService') return { save: saveCredentials }
        if (name === 'integrationStateService') return { upsert: upsertState }
        if (name === 'schedulerService') return { register }
        throw new Error(`[internal] unexpected registration: ${name}`)
      },
    }

    await setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'org-1' } as never)

    expect(saveCredentials).toHaveBeenCalledWith('sync_excel', {}, { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(upsertState).toHaveBeenCalledWith('sync_excel', { isEnabled: true }, { tenantId: 'tenant-1', organizationId: 'org-1' })

    const scheduleId = stableScheduleUuid(SYNC_EXCEL_RETENTION_SCHEDULE_KEY)
    const call = register.mock.calls[0]?.[0]
    expect(call).toMatchObject({
      id: scheduleId,
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: SYNC_EXCEL_MODULE_ID },
      sourceType: 'module',
      sourceModule: SYNC_EXCEL_MODULE_ID,
    })
    expect(call && 'isEnabled' in call).toBe(false)
    expect(stored.get(scheduleId)?.isEnabled).toBe(true)

    // Operator disables schedule; seeding a second tenant must preserve isEnabled: false.
    stored.get(scheduleId)!.isEnabled = false
    await setup.seedDefaults?.({ container, tenantId: 'tenant-2', organizationId: 'org-2' } as never)

    expect(stored.get(scheduleId)?.isEnabled).toBe(false)
  })

  it('skips schedule registration cleanly when schedulerService is unavailable', async () => {
    const saveCredentials = jest.fn(async () => undefined)
    const upsertState = jest.fn(async () => undefined)
    const resolve = jest.fn((name: string) => {
      if (name === 'integrationCredentialsService') return { save: saveCredentials }
      if (name === 'integrationStateService') return { upsert: upsertState }
      throw new Error(`[internal] unexpected registration: ${name}`)
    })
    const container = {
      hasRegistration: () => false,
      resolve,
    }

    await expect(
      setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'org-1' } as never),
    ).resolves.toBeUndefined()
    expect(saveCredentials).toHaveBeenCalledTimes(1)
    expect(upsertState).toHaveBeenCalledTimes(1)
    expect(resolve).not.toHaveBeenCalledWith('schedulerService')
  })
})
