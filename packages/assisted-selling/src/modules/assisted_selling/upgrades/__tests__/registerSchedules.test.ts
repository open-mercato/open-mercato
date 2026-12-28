import type { EntityManager } from '@mikro-orm/postgresql'
import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import es from '../../i18n/es.json'
import ko from '../../i18n/ko.json'
import pl from '../../i18n/pl.json'
import compatDe from '@open-mercato/core/compat/locales/assisted_selling/de.json'
import compatEn from '@open-mercato/core/compat/locales/assisted_selling/en.json'
import compatEs from '@open-mercato/core/compat/locales/assisted_selling/es.json'
import compatKo from '@open-mercato/core/compat/locales/assisted_selling/ko.json'
import compatPl from '@open-mercato/core/compat/locales/assisted_selling/pl.json'
import moduleUpgrades, { upgradeActions } from '../../upgrades'
import { idleCloseScheduleId, retentionScheduleId } from '../../lib/scheduling'
import action from '../0.12.0-register-schedules'

const LOCALES: Record<string, Record<string, string>> = { de, en, es, ko, pl }
const COMPAT: Record<string, Record<string, string>> = { de: compatDe, en: compatEn, es: compatEs, ko: compatKo, pl: compatPl }

function makeContext(options: { hasScheduler?: boolean; register?: jest.Mock } = {}) {
  const register = options.register ?? jest.fn(async (..._args: unknown[]) => undefined)
  const container = {
    hasRegistration: (name: string) => name === 'schedulerService' && (options.hasScheduler ?? true),
    resolve: (name: string) => {
      if (name === 'schedulerService') return { ensureModuleSchedule: register }
      throw new Error(`[internal] unexpected dependency ${name}`)
    },
  }
  const em = {} as EntityManager
  const deferAfterCommit = jest.fn()
  const context = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    container,
    em,
    deferAfterCommit,
  } as unknown as UpgradeActionContext
  return { context, register, em, deferAfterCommit }
}

describe('assisted_selling.register-schedules upgrade action', () => {
  it('ships in the module manifest at 0.12.0, organization-scoped, requiring the scheduler', () => {
    expect(upgradeActions).toEqual([action])
    expect(moduleUpgrades).toBe(upgradeActions)
    expect(action).toEqual(expect.objectContaining({
      id: 'assisted_selling.register-schedules',
      version: '0.12.0',
      scope: 'organization',
      requiredModules: ['scheduler'],
    }))
    expect(action.down).toBeUndefined()
  })

  it('registers both schedules of the organization inside the ledger transaction', async () => {
    const { context, register, em, deferAfterCommit } = makeContext()
    await action.run(context)
    expect(register).toHaveBeenCalledTimes(2)
    expect(register).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: idleCloseScheduleId(context.organizationId) }), { em, afterCommit: deferAfterCommit })
    expect(register).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: retentionScheduleId(context.organizationId) }), { em, afterCommit: deferAfterCommit })
  })

  it('rethrows a registration failure after one attempt so the ledger rolls back', async () => {
    const failure = new Error('scheduler down')
    const { context, register } = makeContext({ register: jest.fn().mockRejectedValue(failure) })
    await expect(action.run(context)).rejects.toBeInstanceOf(AggregateError)
    expect(register).toHaveBeenCalledTimes(2)
  })

  it('fails without the scheduler service so the action is not recorded as done', async () => {
    const { context, register } = makeContext({ hasScheduler: false })
    await expect(action.run(context)).rejects.toThrow('schedulerService is not registered')
    expect(register).not.toHaveBeenCalled()
  })

  it.each(Object.keys(LOCALES))('has every key translated in %s and mirrored in the compat locale', (locale) => {
    for (const key of [action.messageKey, action.ctaKey, action.successKey, action.loadingKey]) {
      expect(LOCALES[locale][key as string]).toEqual(expect.any(String))
      if (locale !== 'en') expect(LOCALES[locale][key as string]).not.toBe(en[key as keyof typeof en])
    }
    expect(COMPAT[locale]).toEqual(LOCALES[locale])
  })
})
