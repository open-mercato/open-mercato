/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'

const mockProvisionDefaultCustomerRoles = jest.fn(async () => undefined)
const mockSyncDefaultCustomerRoleAcls = jest.fn(async () => undefined)
const mockRegisterRetentionSchedules = jest.fn(async () => [])
const mockReportError = jest.fn()
const mockWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/modules/registry', () => ({
  tryGetModules: jest.fn(() => []),
}))

jest.mock('../lib/defaultCustomerRoles', () => ({
  DEFAULT_CUSTOMER_ROLE_FEATURES: {},
  provisionDefaultCustomerRoles: (...args: unknown[]) => mockProvisionDefaultCustomerRoles(...args),
}))

jest.mock('../lib/customerRoleAclSync', () => ({
  syncDefaultCustomerRoleAcls: (...args: unknown[]) => mockSyncDefaultCustomerRoleAcls(...args),
}))

jest.mock('../lib/retention', () => ({
  registerCustomerAccountsRetentionSchedules: (...args: unknown[]) => mockRegisterRetentionSchedules(...args),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    child: () => ({
      warn: (...args: unknown[]) => mockWarn(...args),
      info: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    }),
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({
    reportError: (...args: unknown[]) => mockReportError(...args),
  }),
}))

import { setup } from '../setup'
import { CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE } from '../lib/deletionCleanup'

describe('customer_accounts setup.seedDefaults', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('registers the deletion cleanup reconciliation schedule when schedulerService is present', async () => {
    const register = jest.fn(async () => undefined)
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register }
        throw new Error(`Unexpected token: ${name}`)
      },
    }

    await setup.seedDefaults!({
      em: {} as never,
      tenantId,
      organizationId,
      container: container as never,
    })

    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeType: 'system',
        targetType: 'queue',
        targetQueue: CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE,
        sourceModule: 'customer_accounts',
        isEnabled: true,
      }),
    )
    expect(mockReportError).not.toHaveBeenCalled()
    expect(mockWarn).not.toHaveBeenCalled()
  })

  it('skips schedule registration without reporting an error when schedulerService is absent', async () => {
    const container = {
      hasRegistration: () => false,
      resolve: jest.fn(),
    }

    await setup.seedDefaults!({
      em: {} as never,
      tenantId,
      organizationId,
      container: container as never,
    })

    expect(container.resolve).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
    expect(mockWarn).not.toHaveBeenCalled()
  })

  it('reports and logs when schedulerService.register rejects for the deletion cleanup schedule', async () => {
    const registrationError = new Error('scheduler database write failed')
    const register = jest.fn(async (registration: { targetQueue?: string }) => {
      if (registration.targetQueue === CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE) {
        throw registrationError
      }
    })
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register }
        throw new Error(`Unexpected token: ${name}`)
      },
    }

    await setup.seedDefaults!({
      em: {} as never,
      tenantId,
      organizationId,
      container: container as never,
    })

    expect(mockWarn).toHaveBeenCalledWith(
      'Failed to register customer deletion cleanup reconciliation schedule',
      expect.objectContaining({
        tenantId,
        organizationId,
        err: registrationError,
      }),
    )
    expect(mockReportError).toHaveBeenCalledWith(registrationError, {
      module: 'customer_accounts',
      code: 'customer_accounts.deletion_cleanup_schedule.register_failed',
    })
  })
})
