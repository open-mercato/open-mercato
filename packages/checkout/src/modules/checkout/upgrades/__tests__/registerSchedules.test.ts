import type { EntityManager } from '@mikro-orm/postgresql'
import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import es from '../../i18n/es.json'
import ko from '../../i18n/ko.json'
import pl from '../../i18n/pl.json'
import checkoutUpgrades, { upgradeActions } from '../../upgrades'
import { CHECKOUT_EXPIRE_SESSIONS_QUEUE } from '../../workers/expire-checkout-sessions.worker'
import action from '../0.12.0-register-schedules'

const LOCALES: Record<string, Record<string, string>> = { de, en, es, ko, pl }

function makeContext(options: { hasScheduler?: boolean } = {}) {
  const register = jest.fn(async (..._args: unknown[]) => undefined)
  const container = {
    hasRegistration: (name: string) => name === 'schedulerService' && (options.hasScheduler ?? true),
    resolve: (name: string) => {
      if (name === 'schedulerService') return { register }
      throw new Error(`[internal] unexpected dependency ${name}`)
    },
  }
  const em = {} as EntityManager
  const deferAfterCommit = jest.fn()
  const context = {
    tenantId: 'tenant-1',
    organizationId: 'organization-1',
    container,
    em,
    deferAfterCommit,
  } as unknown as UpgradeActionContext
  return { context, register, em, deferAfterCommit }
}

describe('checkout.register-schedules upgrade action', () => {
  it('ships in the checkout manifest at 0.12.0, organization-scoped', () => {
    expect(upgradeActions).toEqual([action])
    expect(checkoutUpgrades).toBe(upgradeActions)
    expect(action).toEqual(expect.objectContaining({ id: 'checkout.register-schedules', version: '0.12.0', scope: 'organization' }))
    expect(action.down).toBeUndefined()
  })

  it('registers the session expiry schedule for the given scope inside the ledger transaction', async () => {
    const { context, register, em, deferAfterCommit } = makeContext()

    await action.run(context)

    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeType: 'organization',
        tenantId: 'tenant-1',
        organizationId: 'organization-1',
        scheduleType: 'interval',
        scheduleValue: '5m',
        timezone: 'UTC',
        targetQueue: CHECKOUT_EXPIRE_SESSIONS_QUEUE,
        targetPayload: { tenantId: 'tenant-1', organizationId: 'organization-1' },
        sourceModule: 'checkout',
      }),
      { em, afterCommit: deferAfterCommit },
    )
  })

  it('does nothing without the scheduler module', async () => {
    const { context, register } = makeContext({ hasScheduler: false })
    await expect(action.run(context)).resolves.toBeUndefined()
    expect(register).not.toHaveBeenCalled()
  })

  it.each(Object.keys(LOCALES))('has every key translated in %s', (locale) => {
    for (const key of [action.messageKey, action.ctaKey, action.successKey, action.loadingKey]) {
      expect(LOCALES[locale][key as string]).toEqual(expect.any(String))
    }
  })
})
