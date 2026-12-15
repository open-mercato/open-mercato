/** @jest-environment node */

import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  ONBOARDING_MODULE_ID,
  ONBOARDING_RETENTION_QUEUE,
  ONBOARDING_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'
import { setup } from '../setup'

describe('onboarding setup schedules', () => {
  it('registers the system onboarding retention schedule in seedDefaults without re-enabling a disabled schedule', async () => {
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

    await setup.seedDefaults?.({ container, tenantId: 'tenant-1', organizationId: 'organization-1' } as never)

    const scheduleId = stableScheduleUuid(ONBOARDING_RETENTION_SCHEDULE_KEY)
    expect(register).toHaveBeenCalledTimes(1)
    const registration = register.mock.calls[0]?.[0]
    expect(registration).toMatchObject({
      id: scheduleId,
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: ONBOARDING_RETENTION_QUEUE,
      targetPayload: { module: ONBOARDING_MODULE_ID },
      sourceType: 'module',
      sourceModule: ONBOARDING_MODULE_ID,
    })
    expect(registration && 'isEnabled' in registration).toBe(false)
    expect(stored.get(scheduleId)?.isEnabled).toBe(true)

    // Admin disables the schedule; a later tenant bootstrap must keep it disabled.
    stored.get(scheduleId)!.isEnabled = false
    await setup.seedDefaults?.({ container, tenantId: 'tenant-2', organizationId: 'organization-2' } as never)

    expect(stored.get(scheduleId)?.isEnabled).toBe(false)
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
