/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '55555555-5555-4555-8555-555555555555'
const otherEmployeeId = '99999999-9999-4999-8999-999999999999'
const apiKeyId = '88888888-8888-4888-8888-888888888888'
const warehouseId = '66666666-6666-4666-8666-666666666666'
const locationId = '77777777-7777-4777-8777-777777777777'
const catalogVariantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const referenceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const commandBusExecuteMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const runCustomRouteAfterInterceptorsMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'em') return { fork: jest.fn() }
    if (name === 'rbacService') return { userHasAllFeatures: (...args: unknown[]) => userHasAllFeaturesMock(...args) }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) =>
    resolveOrganizationScopeForRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-route-interceptor', () => ({
  runCustomRouteAfterInterceptors: (...args: unknown[]) => runCustomRouteAfterInterceptorsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { POST } from '../cycle-count/route'

function cycleCountRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/wms/inventory/cycle-count', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const baseBody = {
  organizationId,
  tenantId,
  warehouseId,
  locationId,
  catalogVariantId,
  countedQuantity: '5',
  reason: 'cycle_count',
  referenceId,
}

function executedInput(): Record<string, unknown> {
  expect(commandBusExecuteMock).toHaveBeenCalledTimes(1)
  const [commandId, options] = commandBusExecuteMock.mock.calls[0] as [string, { input: Record<string, unknown> }]
  expect(commandId).toBe('wms.inventory.cycleCount')
  return options.input
}

describe('POST /api/wms/inventory/cycle-count actor binding', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    userHasAllFeaturesMock.mockResolvedValue(true)
    getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
    })
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      runAfterSuccess: jest.fn(async () => undefined),
    })
    commandBusExecuteMock.mockResolvedValue({
      result: { adjustmentDelta: '0', movementId: null },
      logEntry: null,
    })
    runCustomRouteAfterInterceptorsMock.mockImplementation(
      async ({ response }: { response: { statusCode: number; body: unknown } }) => ({
        ok: true,
        statusCode: response.statusCode,
        body: response.body,
      }),
    )
  })

  it('AC-1: records the authenticated user as performedBy even when the body names another employee', async () => {
    const response = await POST(cycleCountRequest({ ...baseBody, performedBy: otherEmployeeId }))

    expect(response.status).toBe(200)
    expect(executedInput().performedBy).toBe(userId)
  })

  it('AC-1: records the authenticated user as performedBy when the body omits it', async () => {
    const response = await POST(cycleCountRequest(baseBody))

    expect(response.status).toBe(200)
    expect(executedInput().performedBy).toBe(userId)
  })

  it('AC-1: records the API key id as performedBy for API key callers', async () => {
    getAuthFromRequestMock.mockResolvedValue({
      sub: `api_key:${apiKeyId}`,
      tenantId,
      orgId: organizationId,
      isApiKey: true,
      keyId: apiKeyId,
    })

    const response = await POST(cycleCountRequest({ ...baseBody, performedBy: otherEmployeeId }))

    expect(response.status).toBe(200)
    expect(executedInput().performedBy).toBe(apiKeyId)
  })
})
