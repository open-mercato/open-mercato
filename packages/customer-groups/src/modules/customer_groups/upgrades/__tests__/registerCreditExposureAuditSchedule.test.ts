import type { EntityManager } from '@mikro-orm/postgresql'
import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import es from '../../i18n/es.json'
import ko from '../../i18n/ko.json'
import pl from '../../i18n/pl.json'
import { CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE } from '../../lib/queues'
import { creditExposureAuditScheduleId } from '../../lib/scheduling'
import customerGroupsUpgrades, { upgradeActions } from '../../upgrades'
import registerApprovalExpirySchedule from '../0.12.0-register-approval-expiry-schedule'
import action from '../0.12.0-register-credit-exposure-audit-schedule'

const LOCALES: Record<string, Record<string, string>> = { de, en, es, ko, pl }
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

function makeContext(options: { hasScheduler?: boolean; exists?: boolean; deferAfterCommit?: boolean } = {}) {
  const register = jest.fn(async (..._args: unknown[]) => undefined)
  const exists = jest.fn(async (_scheduleId: string) => options.exists ?? false)
  const resolve = jest.fn((name: string) => {
    if (name === 'schedulerService') return { register, exists }
    throw new Error(`[internal] unexpected dependency ${name}`)
  })
  const container = {
    hasRegistration: (name: string) => name === 'schedulerService' && (options.hasScheduler ?? true),
    resolve,
  }
  const em = {} as EntityManager
  const deferAfterCommit = options.deferAfterCommit === false ? undefined : jest.fn()
  const context = {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    container,
    em,
    deferAfterCommit,
  } as unknown as UpgradeActionContext
  return { context, register, exists, resolve, em, deferAfterCommit }
}

describe('customer_groups.register-credit-exposure-audit-schedule upgrade action', () => {
  it('ships in the customer_groups manifest at 0.12.0, organization-scoped, after the approval-expiry action', () => {
    expect(upgradeActions).toEqual([registerApprovalExpirySchedule, action])
    expect(customerGroupsUpgrades).toBe(upgradeActions)
    expect(action).toEqual(expect.objectContaining({
      id: 'customer_groups.register-credit-exposure-audit-schedule',
      version: '0.12.0',
      scope: 'organization',
      requiredModules: ['scheduler'],
    }))
    expect(action.down).toBeUndefined()
  })

  it('registers the audit once for the given organization inside the ledger transaction', async () => {
    const { context, register, exists, em, deferAfterCommit } = makeContext()

    await action.run(context)

    expect(exists).toHaveBeenCalledWith(creditExposureAuditScheduleId(TENANT_ID, ORG_ID))
    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        id: creditExposureAuditScheduleId(TENANT_ID, ORG_ID),
        scopeType: 'organization',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetQueue: CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE,
        targetPayload: { scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
        sourceModule: 'customer_groups',
      }),
      { em, afterCommit: deferAfterCommit },
    )
  })

  it('registers without transaction options when the runner defers nothing', async () => {
    const { context, register } = makeContext({ deferAfterCommit: false })

    await action.run(context)

    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]).toHaveLength(1)
  })

  it('leaves an existing schedule as it is, so an operator-disabled audit stays disabled', async () => {
    const { context, register } = makeContext({ exists: true })

    await action.run(context)

    expect(register).not.toHaveBeenCalled()
  })

  it('does nothing without the scheduler service', async () => {
    const { context, register, resolve } = makeContext({ hasScheduler: false })

    await expect(action.run(context)).resolves.toBeUndefined()

    expect(resolve).not.toHaveBeenCalled()
    expect(register).not.toHaveBeenCalled()
  })

  it.each(Object.keys(LOCALES))('has every key translated in %s', (locale) => {
    for (const key of [action.messageKey, action.ctaKey, action.successKey, action.loadingKey]) {
      expect(LOCALES[locale][key as string]).toEqual(expect.any(String))
      if (locale !== 'en') expect(LOCALES[locale][key as string]).not.toBe(LOCALES.en[key as string])
    }
  })
})
