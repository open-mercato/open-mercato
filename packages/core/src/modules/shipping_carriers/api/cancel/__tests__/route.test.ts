/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/shipping_carriers/api/cancel/route'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import {
  CarrierShipmentNotFoundError,
  ShipmentCancelInProgressError,
} from '@open-mercato/core/modules/shipping_carriers/lib/shipping-service'
import { ShipmentCancelNotAllowedError } from '@open-mercato/core/modules/shipping_carriers/lib/status-sync'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const shipmentId = '44444444-4444-4444-8444-444444444444'

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const cancelShipmentMock = jest.fn()
const translateMock = jest.fn((_key: string, fallback: string) => fallback)
const reportErrorMock = jest.fn()
const loggerErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    tenantId,
    orgId: organizationId,
    sub: userId,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'crudMutationGuardService') return mutationGuard
      if (name === 'shippingCarrierService') {
        return { cancelShipment: cancelShipmentMock }
      }
      throw new Error(`Unexpected container resolve: ${name}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: translateMock, t: translateMock })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    error: (...args: unknown[]) => loggerErrorMock(...args),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    child: function child() { return this },
  }),
}))

function createMockRequest(body: unknown): Request {
  return new Request('http://localhost/api/shipping-carriers/cancel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const validCancelPayload = {
  providerKey: 'test-carrier',
  shipmentId,
  reason: 'Customer requested',
}

function createNotFoundErrorFromSeparateBundle(): Error {
  let separateCopy: typeof import('@open-mercato/core/modules/shipping_carriers/lib/shipping-service') | undefined
  jest.isolateModules(() => {
    separateCopy = jest.requireActual('@open-mercato/core/modules/shipping_carriers/lib/shipping-service')
  })
  if (!separateCopy) throw new Error('[internal] shipping-service did not load')
  const error = new separateCopy.CarrierShipmentNotFoundError()
  expect(error).not.toBeInstanceOf(CarrierShipmentNotFoundError)
  return error
}

function createCancelInProgressErrorFromSeparateBundle(): Error {
  let separateCopy: typeof import('@open-mercato/core/modules/shipping_carriers/lib/shipping-service') | undefined
  jest.isolateModules(() => {
    separateCopy = jest.requireActual('@open-mercato/core/modules/shipping_carriers/lib/shipping-service')
  })
  if (!separateCopy) throw new Error('[internal] shipping-service did not load')
  const error = new separateCopy.ShipmentCancelInProgressError(shipmentId)
  expect(error).not.toBeInstanceOf(ShipmentCancelInProgressError)
  return error
}

function createCancelNotAllowedErrorFromSeparateBundle(status: string): Error {
  let separateCopy: typeof import('@open-mercato/core/modules/shipping_carriers/lib/status-sync') | undefined
  jest.isolateModules(() => {
    separateCopy = jest.requireActual('@open-mercato/core/modules/shipping_carriers/lib/status-sync')
  })
  if (!separateCopy) throw new Error('[internal] status-sync did not load')
  const error = new separateCopy.ShipmentCancelNotAllowedError(status)
  expect(error).not.toBeInstanceOf(ShipmentCancelNotAllowedError)
  return error
}

describe('shipping carrier cancel route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    cancelShipmentMock.mockResolvedValue({ status: 'cancelled' })
  })

  it('runs the mutation guard before cancelling a shipment', async () => {
    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(200)
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'shipping_carriers.shipment',
        resourceId: shipmentId,
        operation: 'custom',
        requestMethod: 'POST',
        mutationPayload: expect.objectContaining({ providerKey: 'test-carrier', shipmentId }),
      }),
    )
  })

  it('runs the after-success hook when the guard requests it', async () => {
    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(200)
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'shipping_carriers.shipment',
        resourceId: shipmentId,
        operation: 'custom',
        requestMethod: 'POST',
        metadata: { token: 'guard' },
      }),
    )
  })

  it('returns the guard error response when the guard blocks cancellation', async () => {
    mutationGuard.validateMutation.mockResolvedValue({ ok: false, status: 422, body: { error: 'blocked' } })

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(422)
    expect(cancelShipmentMock).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('does not run the after-success hook when the guard does not request it', async () => {
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: false })

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(200)
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('returns 404 instead of an upstream error when the shipment is not found in scope', async () => {
    cancelShipmentMock.mockRejectedValueOnce(new CarrierShipmentNotFoundError())

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Shipment not found' })
    expect(translateMock).toHaveBeenCalledWith('shipping_carriers.errors.shipmentNotFound', 'Shipment not found')
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('returns 404 when the not-found error comes from a separately bundled copy of the service', async () => {
    cancelShipmentMock.mockRejectedValueOnce(createNotFoundErrorFromSeparateBundle())

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Shipment not found' })
  })

  it('returns 409 conflict when another cancellation is already in progress', async () => {
    cancelShipmentMock.mockRejectedValueOnce(new ShipmentCancelInProgressError(shipmentId))

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Shipment cancellation is already in progress',
      code: 'cancel_in_progress',
    })
    expect(translateMock).toHaveBeenCalledWith(
      'shipping_carriers.errors.cancelInProgress',
      'Shipment cancellation is already in progress',
    )
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('returns 409 when the cancel-in-progress error comes from a separately bundled copy of the service', async () => {
    cancelShipmentMock.mockRejectedValueOnce(createCancelInProgressErrorFromSeparateBundle())

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Shipment cancellation is already in progress',
      code: 'cancel_in_progress',
    })
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('returns 422 when the shipment is already cancelled (including cross-bundle error)', async () => {
    cancelShipmentMock.mockRejectedValueOnce(createCancelNotAllowedErrorFromSeparateBundle('cancelled'))

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({
      error: 'Shipment cannot be cancelled in its current status: cancelled',
    })
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('returns 503 for transient_db advisory lock failure without reporting an upstream error', async () => {
    const lockError = new AdvisoryLockUnavailableError(
      'transient_db',
      `shipping_carriers:cancel:${tenantId}:${organizationId}:${shipmentId}`,
    )
    cancelShipmentMock.mockRejectedValueOnce(lockError)

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Service temporarily unavailable. Please try again in a moment.',
    })
    expect(translateMock).toHaveBeenCalledWith(
      'api.errors.serviceUnavailable',
      'Service temporarily unavailable. Please try again in a moment.',
    )
    expect(loggerErrorMock).toHaveBeenCalledWith(
      'Cancel lock unavailable',
      { routeId: 'cancel.post', reason: 'transient_db', err: lockError },
    )
    expect(reportErrorMock).toHaveBeenCalledWith(lockError, {
      module: 'shipping_carriers',
      code: 'shipping_carriers.cancel_lock_transient_db',
      attributes: { routeId: 'cancel.post', reason: 'transient_db' },
    })
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('returns 500 for commit_unknown advisory lock failure without reporting an upstream error', async () => {
    const lockError = new AdvisoryLockUnavailableError(
      'commit_unknown',
      `shipping_carriers:cancel:${tenantId}:${organizationId}:${shipmentId}`,
    )
    cancelShipmentMock.mockRejectedValueOnce(lockError)

    const response = await POST(createMockRequest(validCancelPayload))

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'Internal server error',
    })
    expect(translateMock).toHaveBeenCalledWith('api.errors.internal', 'Internal server error')
    expect(loggerErrorMock).toHaveBeenCalledWith(
      'Cancel lock unavailable',
      { routeId: 'cancel.post', reason: 'commit_unknown', err: lockError },
    )
    expect(reportErrorMock).toHaveBeenCalledWith(lockError, {
      module: 'shipping_carriers',
      code: 'shipping_carriers.cancel_lock_commit_unknown',
      attributes: { routeId: 'cancel.post', reason: 'commit_unknown' },
    })
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })
})
