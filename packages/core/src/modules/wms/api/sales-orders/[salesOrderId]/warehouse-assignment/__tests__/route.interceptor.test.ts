/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const salesOrderId = '44444444-4444-4444-8444-444444444444'
const childOrganizationId = '55555555-5555-4555-8555-555555555555'
const otherOrganizationId = '66666666-6666-4666-8666-666666666666'

const commandBusExecuteMock = jest.fn()
const validateCrudMutationGuardMock = jest.fn()
const runCrudMutationGuardAfterSuccessMock = jest.fn()
const runCustomRouteAfterInterceptorsMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'em') return { fork: jest.fn() }
    if (name === 'rbacService') return { userHasAllFeatures: userHasAllFeaturesMock }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: userId,
    tenantId,
    orgId: organizationId,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId, childOrganizationId],
    allowedIds: [organizationId, childOrganizationId],
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard', () => ({
  validateCrudMutationGuard: (...args: unknown[]) => validateCrudMutationGuardMock(...args),
  runCrudMutationGuardAfterSuccess: (...args: unknown[]) => runCrudMutationGuardAfterSuccessMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-route-interceptor', () => ({
  runCustomRouteAfterInterceptors: (...args: unknown[]) => runCustomRouteAfterInterceptorsMock(...args),
}))

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { DELETE } from '../route'

function deleteRequest(body?: Record<string, string>): Request {
  return new Request(`http://localhost/api/wms/sales-orders/${salesOrderId}/warehouse-assignment`, {
    method: 'DELETE',
    body: body ? JSON.stringify(body) : undefined,
  })
}

const routeContext = { params: { salesOrderId } }

describe('wms sales-order warehouse-assignment DELETE command interceptor rejections', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    validateCrudMutationGuardMock.mockResolvedValue({ ok: true, shouldRunAfterSuccess: false, metadata: null })
    runCrudMutationGuardAfterSuccessMock.mockResolvedValue(undefined)
    commandBusExecuteMock.mockResolvedValue({ result: null, logEntry: null })
    userHasAllFeaturesMock.mockResolvedValue(true)
    runCustomRouteAfterInterceptorsMock.mockImplementation(async ({ response }: { response: { statusCode: number; body: unknown } }) => ({
      ok: true,
      statusCode: response.statusCode,
      body: response.body,
    }))
  })

  it('removes the assignment when nothing blocks the command', async () => {
    const response = await DELETE(deleteRequest(), routeContext)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'wms.sales-order.unassign-warehouse',
      expect.objectContaining({
        input: expect.objectContaining({ salesOrderId, tenantId, organizationId }),
      }),
    )
  })

  it('uses the requested child organization and the authenticated tenant', async () => {
    const response = await DELETE(deleteRequest({
      organizationId: childOrganizationId,
      tenantId: '77777777-7777-4777-8777-777777777777',
    }), routeContext)

    expect(response.status).toBe(200)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['wms.manage_reservations'], {
      tenantId,
      organizationId: childOrganizationId,
    })
    expect(validateCrudMutationGuardMock).toHaveBeenCalledWith(container, expect.objectContaining({
      tenantId,
      organizationId: childOrganizationId,
    }))
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'wms.sales-order.unassign-warehouse',
      expect.objectContaining({
        input: { salesOrderId, tenantId, organizationId: childOrganizationId },
      }),
    )
  })

  it('rejects an organization outside the caller scope before the mutation guard', async () => {
    const response = await DELETE(deleteRequest({ organizationId: otherOrganizationId }), routeContext)

    expect(response.status).toBe(403)
    expect(validateCrudMutationGuardMock).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('requires the reservation feature in an allowed target organization before the mutation guard', async () => {
    userHasAllFeaturesMock.mockResolvedValue(false)
    const response = await DELETE(deleteRequest({ organizationId: childOrganizationId }), routeContext)

    expect(response.status).toBe(403)
    expect(validateCrudMutationGuardMock).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('surfaces the status and body of an interceptor rejection that carries one', async () => {
    commandBusExecuteMock.mockRejectedValueOnce(
      new CommandInterceptorError('Unassignment blocked by policy', {
        status: 422,
        body: { error: 'Unassignment blocked by policy', policy: 'reserved-stock' },
      }),
    )

    const response = await DELETE(deleteRequest(), routeContext)

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({
      error: 'Unassignment blocked by policy',
      policy: 'reserved-stock',
    })
  })

  it('keeps the generic 500 when an interceptor rejection carries no status', async () => {
    commandBusExecuteMock.mockRejectedValueOnce(new CommandInterceptorError('Blocked without a status'))

    const response = await DELETE(deleteRequest(), routeContext)

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'Internal server error' })
  })
})
