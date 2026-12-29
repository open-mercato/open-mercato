import type { EntityManager } from '@mikro-orm/postgresql'
import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import es from '../../i18n/es.json'
import ko from '../../i18n/ko.json'
import pl from '../../i18n/pl.json'
import { AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE, AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE } from '../../lib/queues'
import { availabilityScheduleId } from '../../lib/scheduling'
import availabilityUpgrades, { upgradeActions } from '../../upgrades'
import action from '../0.12.0-register-reservation-sweep-schedules'

const LOCALES: Record<string, Record<string, string>> = { de, en, es, ko, pl }
const TENANT_ID = '11111111-1111-4111-8111-111111111111'

function makeContext(options: { hasScheduler?: boolean; existing?: string[]; deferAfterCommit?: boolean } = {}) {
  const register = jest.fn(async (..._args: unknown[]) => undefined)
  const exists = jest.fn(async (scheduleId: string) => (options.existing ?? []).includes(scheduleId))
  const container = {
    hasRegistration: (name: string) => name === 'schedulerService' && (options.hasScheduler ?? true),
    resolve: (name: string) => {
      if (name === 'schedulerService') return { register, exists }
      throw new Error(`[internal] unexpected dependency ${name}`)
    },
  }
  const em = {} as EntityManager
  const deferAfterCommit = options.deferAfterCommit === false ? undefined : jest.fn()
  const context = {
    tenantId: TENANT_ID,
    organizationId: 'organization-1',
    container,
    em,
    deferAfterCommit,
  } as unknown as UpgradeActionContext
  return { context, register, exists, em, deferAfterCommit }
}

describe('availability.register-reservation-sweep-schedules upgrade action', () => {
  it('ships in the availability manifest at 0.12.0, tenant-scoped, scheduler-gated and without down', () => {
    expect(upgradeActions).toEqual([action])
    expect(availabilityUpgrades).toBe(upgradeActions)
    expect(action).toEqual(
      expect.objectContaining({
        id: 'availability.register-reservation-sweep-schedules',
        version: '0.12.0',
        scope: 'tenant',
        requiredModules: ['scheduler'],
      }),
    )
    expect(action.down).toBeUndefined()
  })

  it('registers both tenant schedules inside the ledger transaction', async () => {
    const { context, register, em, deferAfterCommit } = makeContext()

    await action.run(context)

    expect(register).toHaveBeenCalledTimes(2)
    const common = {
      scopeType: 'tenant',
      tenantId: TENANT_ID,
      scheduleType: 'interval',
      timezone: 'UTC',
      targetPayload: { scope: { tenantId: TENANT_ID } },
      sourceModule: 'availability',
      isEnabled: true,
    }
    expect(register).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ ...common, scheduleValue: '60s', targetQueue: AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE }),
      { em, afterCommit: deferAfterCommit },
    )
    expect(register).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ ...common, scheduleValue: '3600s', targetQueue: AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE }),
      { em, afterCommit: deferAfterCommit },
    )
    for (const [registration] of register.mock.calls) expect(registration).not.toHaveProperty('organizationId')
  })

  it('keeps an existing schedule as it is, so an operator who disabled a sweep keeps it disabled', async () => {
    const existing = availabilityScheduleId('expire-reservations', TENANT_ID)
    const { context, register, exists } = makeContext({ existing: [existing] })

    await action.run(context)

    expect(exists).toHaveBeenCalledWith(existing)
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0][0]).toMatchObject({
      id: availabilityScheduleId('reconcile-reservations', TENANT_ID),
      targetQueue: AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE,
    })
  })

  it('registers without transaction options when the runner gives no deferAfterCommit', async () => {
    const { context, register } = makeContext({ deferAfterCommit: false })

    await action.run(context)

    expect(register.mock.calls.map((call) => call.length)).toEqual([1, 1])
  })

  it.each(Object.keys(LOCALES))('has every key translated in %s', (locale) => {
    for (const key of [action.messageKey, action.ctaKey, action.successKey, action.loadingKey]) {
      expect(LOCALES[locale][key as string]).toEqual(expect.any(String))
      if (locale !== 'en') expect(LOCALES[locale][key as string]).not.toBe(LOCALES.en[key as string])
    }
  })
})
