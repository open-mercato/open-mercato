import {
  stableScheduleUuid,
  type RetentionScheduleContainer,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  FORMS_MODULE_ID,
  FORMS_RETENTION_PURGE_QUEUE,
  FORMS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'
import { setup as formsSetup } from '../setup'

describe('forms setup operational retention schedule registration', () => {
  it('registers the daily system forms-retention-purge schedule from seedDefaults without isEnabled', async () => {
    const register = jest.fn(async () => undefined)
    const container: RetentionScheduleContainer = {
      hasRegistration: (name) => name === 'schedulerService',
      resolve: <T,>() => ({ register }) as unknown as T,
    }

    await formsSetup.seedDefaults!({
      em: {} as never,
      container: container as never,
      tenantId: '00000000-0000-0000-0000-000000000002',
      organizationId: '00000000-0000-0000-0000-000000000001',
    })

    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        id: stableScheduleUuid(FORMS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: FORMS_RETENTION_PURGE_QUEUE,
        targetPayload: {},
        sourceType: 'module',
        sourceModule: FORMS_MODULE_ID,
      }),
    )
    expect('isEnabled' in (register.mock.calls[0][0] as Record<string, unknown>)).toBe(false)
  })

  it('no-ops cleanly when schedulerService is not registered', async () => {
    const resolve = jest.fn()
    const container: RetentionScheduleContainer = {
      hasRegistration: () => false,
      resolve,
    }

    await expect(
      formsSetup.seedDefaults!({
        em: {} as never,
        container: container as never,
        tenantId: '00000000-0000-0000-0000-000000000002',
        organizationId: '00000000-0000-0000-0000-000000000001',
      }),
    ).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })
})
