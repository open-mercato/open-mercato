/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const settingsId = '99999999-9999-4999-8999-999999999999'

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const commandBusExecuteMock = jest.fn()
const loadCustomerSettingsMock = jest.fn()

const commandBus = { execute: commandBusExecuteMock }
const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'crudMutationGuardService') return mutationGuard
    if (token === 'commandBus') return commandBus
    if (token === 'em') return {}
    return {}
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: organizationId,
    filterIds: [organizationId],
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../../../../commands/settings', () => ({
  loadCustomerSettings: (...args: unknown[]) => loadCustomerSettingsMock(...args),
}))

import { GET, PUT, metadata } from '../route'

const putRequest = () =>
  new Request('http://localhost/api/customers/settings/address-format', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ addressFormat: 'street_first' }),
  })

describe('customers settings address-format route access', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('lets any signed-in user read the format and keeps the update behind the settings permission', () => {
    expect(metadata.GET).toEqual({ requireAuth: true })
    expect(metadata.PUT).toEqual({ requireAuth: true, requireFeatures: ['customers.settings.manage'] })
  })

  it('returns the format of the organization of the request', async () => {
    loadCustomerSettingsMock.mockResolvedValue({ addressFormat: 'street_first' })

    const response = await GET(new Request('http://localhost/api/customers/settings/address-format'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ addressFormat: 'street_first' })
    expect(loadCustomerSettingsMock).toHaveBeenCalledWith(expect.anything(), { tenantId, organizationId })
  })
})

describe('customers settings address-format route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    commandBusExecuteMock.mockResolvedValue({ result: { settingsId, addressFormat: 'street_first' } })
    loadCustomerSettingsMock.mockResolvedValue(null)
  })

  it('runs the guard before save and the after-success hook on success', async () => {
    const response = await PUT(putRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ addressFormat: 'street_first' })
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.settings',
        resourceId: organizationId,
        operation: 'update',
        mutationPayload: expect.objectContaining({ addressFormat: 'street_first' }),
      }),
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith('customers.settings.save', expect.anything())
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalled()
  })

  it('short-circuits save when the guard blocks the mutation', async () => {
    mutationGuard.validateMutation.mockResolvedValueOnce({ ok: false, status: 423, body: { error: 'locked' } })

    const response = await PUT(putRequest())

    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'locked' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })
})
