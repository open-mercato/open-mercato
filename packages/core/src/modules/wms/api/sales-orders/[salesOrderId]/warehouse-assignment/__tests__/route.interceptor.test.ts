/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const salesOrderId = '44444444-4444-4444-8444-444444444444'
const warehouseId = '55555555-5555-4555-8555-555555555555'
const assignmentId = '66666666-6666-4666-8666-666666666666'

const commandBusExecuteMock = jest.fn()
const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const runCustomRouteAfterInterceptorsMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'em') return { fork: jest.fn() }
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
    filterIds: [organizationId],
    allowedIds: [organizationId],
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-route-interceptor', () => ({
  runCustomRouteAfterInterceptors: (...args: unknown[]) => runCustomRouteAfterInterceptorsMock(...args),
}))

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { DELETE, PATCH, PUT } from '../route'

function deleteRequest(): Request {
  return new Request(`http://localhost/api/wms/sales-orders/${salesOrderId}/warehouse-assignment`, {
    method: 'DELETE',
  })
}

const routeContext = { params: { salesOrderId } }

beforeEach(() => {
  jest.clearAllMocks()
  mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: false, metadata: null })
  mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
  commandBusExecuteMock.mockReset().mockResolvedValue({ result: null, logEntry: null })
  runCustomRouteAfterInterceptorsMock.mockImplementation(async ({ response }: { response: { statusCode: number; body: unknown } }) => ({
    ok: true,
    statusCode: response.statusCode,
    body: response.body,
  }))
})

describe.each([
  { method: 'PUT', handler: PUT },
  { method: 'PATCH', handler: PATCH },
])('wms sales-order warehouse-assignment $method validation', ({ method, handler }) => {
  const assignmentBody = { tenantId, organizationId, warehouseId }

  function assignmentRequest(orderId: string, body: string): Request {
    return new Request(`http://localhost/api/wms/sales-orders/${orderId}/warehouse-assignment`, {
      method,
      headers: { 'content-type': 'application/json' },
      body,
    })
  }

  it.each([
    { name: 'invalid order ID', orderId: 'invalid', body: JSON.stringify(assignmentBody), field: 'salesOrderId' },
    { name: 'malformed JSON', orderId: salesOrderId, body: '{', field: 'warehouseId' },
    { name: 'missing warehouse', orderId: salesOrderId, body: JSON.stringify({ tenantId, organizationId }), field: 'warehouseId' },
    { name: 'missing organization', orderId: salesOrderId, body: JSON.stringify({ tenantId, warehouseId }), field: 'organizationId' },
    { name: 'missing tenant', orderId: salesOrderId, body: JSON.stringify({ organizationId, warehouseId }), field: 'tenantId' },
  ])('returns 400 without dispatching a write for $name', async ({ orderId, body, field }) => {
    const response = await handler(assignmentRequest(orderId, body), { params: { salesOrderId: orderId } })

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'Validation failed',
      details: expect.arrayContaining([expect.objectContaining({ path: [field] })]),
    })
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(runCustomRouteAfterInterceptorsMock).not.toHaveBeenCalled()
  })

  it('passes validated assignments through the existing guarded command', async () => {
    commandBusExecuteMock.mockResolvedValueOnce({ result: { assignmentId, warehouseId }, logEntry: null })

    const response = await handler(assignmentRequest(salesOrderId, JSON.stringify(assignmentBody)), routeContext)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true, assignmentId, warehouseId })
    expect(mutationGuard.validateMutation).toHaveBeenCalledTimes(1)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'wms.sales-order.assign-warehouse',
      expect.objectContaining({ input: { ...assignmentBody, salesOrderId } }),
    )
    expect(runCustomRouteAfterInterceptorsMock).toHaveBeenCalledTimes(1)
  })
})

describe('wms sales-order warehouse-assignment DELETE command interceptor rejections', () => {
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
