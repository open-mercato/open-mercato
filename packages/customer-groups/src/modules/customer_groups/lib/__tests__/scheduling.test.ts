const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import es from '../../i18n/es.json'
import ko from '../../i18n/ko.json'
import pl from '../../i18n/pl.json'
import { CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE, CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE } from '../queues'
import {
  CREDIT_EXPOSURE_AUDIT_CRON,
  EXPIRE_APPROVALS_SCHEDULE_VALUE,
  creditExposureAuditScheduleId,
  expireApprovalsScheduleId,
  registerCreditExposureAuditSchedule,
  registerCustomerGroupsSchedules,
  stableScheduleUuid,
} from '../scheduling'
import setup from '../../setup'
import { upgradeActions } from '../../upgrades'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-999999999999'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '22222222-2222-4222-8222-999999999999'
const locales: Record<string, Record<string, string>> = { de, en, es, ko, pl }

function containerWithScheduler() {
  const register = jest.fn(async (_registration: Record<string, unknown>, _options?: unknown) => {})
  const exists = jest.fn(async (_scheduleId: string) => false)
  const container = {
    hasRegistration: (name: string) => name === 'schedulerService',
    resolve: jest.fn(() => ({ register, exists })),
  }
  return { container, register, exists }
}

describe('registerCustomerGroupsSchedules', () => {
  it('registers the hourly tenant-scoped expire-approvals schedule and the daily audit of the organization', async () => {
    const { container, register } = containerWithScheduler()

    await registerCustomerGroupsSchedules(container, { tenantId: TENANT_ID, organizationId: ORG_ID })

    expect(register).toHaveBeenCalledTimes(2)
    expect(register.mock.calls[0]).toHaveLength(1)
    expect(register.mock.calls[0][0]).toMatchObject({
      id: expireApprovalsScheduleId(TENANT_ID),
      name: 'Customer purchase approval expiry sweep',
      scopeType: 'tenant',
      tenantId: TENANT_ID,
      scheduleType: 'interval',
      scheduleValue: '3600s',
      targetType: 'queue',
      targetQueue: CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE,
      targetPayload: { scope: { tenantId: TENANT_ID } },
      sourceType: 'module',
      sourceModule: 'customer_groups',
      isEnabled: true,
    })
    expect(register.mock.calls[0][0]).not.toHaveProperty('organizationId')
    expect(EXPIRE_APPROVALS_SCHEDULE_VALUE).toBe('3600s')
    expect(register.mock.calls[1]).toHaveLength(1)
    expect(register.mock.calls[1][0]).toEqual({
      id: creditExposureAuditScheduleId(TENANT_ID, ORG_ID),
      name: 'Customer credit exposure audit',
      description: 'Daily, per organization: compares each credit ledger balance with its recomputed exposure.',
      scopeType: 'organization',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE,
      targetPayload: { scope: { tenantId: TENANT_ID, organizationId: ORG_ID } },
      sourceType: 'module',
      sourceModule: 'customer_groups',
    })
    expect(register.mock.calls[1][0]).not.toHaveProperty('isEnabled')
    expect(CREDIT_EXPOSURE_AUDIT_CRON).toBe('0 3 * * *')
  })

  it('registers only the tenant schedule without an organization', async () => {
    const { container, register } = containerWithScheduler()

    await registerCustomerGroupsSchedules(container, { tenantId: TENANT_ID })

    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ id: expireApprovalsScheduleId(TENANT_ID) }))
  })

  it('passes transaction options through to the scheduler', async () => {
    const { container, register } = containerWithScheduler()
    const options = { em: {}, afterCommit: jest.fn() }

    await registerCustomerGroupsSchedules(container, { tenantId: TENANT_ID, organizationId: ORG_ID }, options)

    expect(register.mock.calls[0][1]).toBe(options)
    expect(register.mock.calls[1][1]).toBe(options)
  })

  it('is a no-op without a container or without the scheduler module', async () => {
    await expect(registerCustomerGroupsSchedules(undefined, { tenantId: TENANT_ID })).resolves.toBeUndefined()
    await expect(registerCreditExposureAuditSchedule(undefined, { tenantId: TENANT_ID, organizationId: ORG_ID })).resolves.toBeUndefined()
    const resolve = jest.fn()
    await registerCustomerGroupsSchedules({ hasRegistration: () => false, resolve }, { tenantId: TENANT_ID, organizationId: ORG_ID })
    await registerCustomerGroupsSchedules({ resolve }, { tenantId: TENANT_ID })
    await registerCreditExposureAuditSchedule({ hasRegistration: () => false, resolve }, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('derives stable per-tenant and per-organization schedule ids so re-registration upserts', () => {
    expect(creditExposureAuditScheduleId(TENANT_ID, ORG_ID)).toBe(creditExposureAuditScheduleId(TENANT_ID, ORG_ID))
    expect(creditExposureAuditScheduleId(TENANT_ID, ORG_ID)).not.toBe(creditExposureAuditScheduleId(TENANT_ID, OTHER_ORG_ID))
    expect(creditExposureAuditScheduleId(TENANT_ID, ORG_ID)).not.toBe(expireApprovalsScheduleId(TENANT_ID))
    expect(expireApprovalsScheduleId(TENANT_ID)).toBe(expireApprovalsScheduleId(TENANT_ID))
    expect(expireApprovalsScheduleId(TENANT_ID)).not.toBe(expireApprovalsScheduleId(OTHER_TENANT_ID))
    expect(stableScheduleUuid('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })
})

describe('setup.seedDefaults', () => {
  type SeedInput = Parameters<NonNullable<typeof setup.seedDefaults>>[0]

  it('registers both schedules of a new tenant', async () => {
    const { container, register } = containerWithScheduler()

    await setup.seedDefaults!({ container, tenantId: TENANT_ID, organizationId: ORG_ID } as unknown as SeedInput)

    expect(register).toHaveBeenCalledTimes(2)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ id: expireApprovalsScheduleId(TENANT_ID) }))
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ id: creditExposureAuditScheduleId(TENANT_ID, ORG_ID) }))
  })

  it('reports a failed registration without failing tenant setup', async () => {
    const { container, register } = containerWithScheduler()
    register.mockRejectedValueOnce(new Error('scheduler down'))

    await expect(setup.seedDefaults!({ container, tenantId: TENANT_ID, organizationId: 'org' } as unknown as SeedInput)).resolves.toBeUndefined()
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'customer_groups.schedules.register_failed' }))
  })
})

describe('setup.onOrganizationCreated', () => {
  type OrganizationInput = Parameters<NonNullable<typeof setup.onOrganizationCreated>>[0]

  beforeEach(() => mockReportError.mockClear())

  it('registers only the credit exposure audit of the new organization', async () => {
    const { container, register } = containerWithScheduler()

    await setup.onOrganizationCreated!({ container, tenantId: TENANT_ID, organizationId: OTHER_ORG_ID } as unknown as OrganizationInput)

    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      id: creditExposureAuditScheduleId(TENANT_ID, OTHER_ORG_ID),
      scopeType: 'organization',
      organizationId: OTHER_ORG_ID,
      targetQueue: CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE,
    }))
    expect(register).not.toHaveBeenCalledWith(expect.objectContaining({ id: expireApprovalsScheduleId(TENANT_ID) }))
  })

  it('reports a failed registration without failing organization setup', async () => {
    const { container, register } = containerWithScheduler()
    register.mockRejectedValueOnce(new Error('scheduler down'))

    await expect(setup.onOrganizationCreated!({ container, tenantId: TENANT_ID, organizationId: ORG_ID } as unknown as OrganizationInput)).resolves.toBeUndefined()
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ code: 'customer_groups.schedules.register_failed' }))
  })
})

describe('customer_groups.register-approval-expiry-schedule', () => {
  const [action] = upgradeActions

  it('registers the same tenant-scoped sweep through the upgrade transaction', async () => {
    expect(action).toMatchObject({
      id: 'customer_groups.register-approval-expiry-schedule',
      requiredModules: ['scheduler'],
      scope: 'tenant',
    })
    const { container, register } = containerWithScheduler()
    const em = {}
    const deferAfterCommit = jest.fn()

    await action.run({
      container,
      em,
      tenantId: TENANT_ID,
      organizationId: 'org',
      deferAfterCommit,
    } as unknown as UpgradeActionContext)

    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      id: expireApprovalsScheduleId(TENANT_ID),
      scopeType: 'tenant',
      targetQueue: CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE,
    }), { em, afterCommit: deferAfterCommit })
  })

  it('preserves an existing schedule', async () => {
    const { container, exists, register } = containerWithScheduler()
    exists.mockResolvedValueOnce(true)

    await action.run({ container, tenantId: TENANT_ID } as unknown as UpgradeActionContext)

    expect(exists).toHaveBeenCalledWith(expireApprovalsScheduleId(TENANT_ID))
    expect(register).not.toHaveBeenCalled()
  })

  it.each(Object.keys(locales))('translates its operator labels in %s', (locale) => {
    for (const key of [action.messageKey, action.ctaKey, action.successKey, action.loadingKey]) {
      expect(locales[locale][key ?? '']).toEqual(expect.any(String))
    }
  })
})
