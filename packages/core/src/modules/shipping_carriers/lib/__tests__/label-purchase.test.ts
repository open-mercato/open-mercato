/** @jest-environment node */

import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CarrierLabelPurchaseAttempt } from '../../data/entities'
import { ShipmentIdempotencyConflictError } from '../shipment-idempotency'
import {
  LabelPurchaseDeclinedError,
  labelPurchaseInputFromSnapshots,
  purchaseLabelForPackingEvent,
  type LabelPurchaseRequest,
  type LabelRequestedEvent,
} from '../label-purchase'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

const findOne = jest.mocked(findOneWithDecryption)

const event: LabelRequestedEvent = {
  packingTaskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  labelRequestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  salesOrderId: '99999999-9999-4999-8999-999999999999',
  salesShipmentId: '77777777-7777-4777-8777-777777777777',
  warehouseId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

const purchaseInput: LabelPurchaseRequest = {
  providerKey: 'mock_carrier',
  orderId: 'ignored-order',
  origin: { countryCode: 'PL', postalCode: '00-001', city: 'Warsaw', line1: '1 Dock' },
  destination: { countryCode: 'PL', postalCode: '30-001', city: 'Krakow', line1: '2 Street' },
  packages: [{ weightKg: 1, lengthCm: 10, widthCm: 10, heightCm: 10 }],
  serviceCode: 'standard',
}

function createDeps(existing: Record<string, unknown> | null, conflict = false) {
  const createShipment = jest.fn(async () => ({ id: 'shipment-1' }))
  const markPrinted = jest.fn(async () => undefined)
  const markFailed = jest.fn(async () => undefined)
  const selectInput = jest.fn(async () => ({ kind: 'ready' as const, input: purchaseInput }))
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn((record: Record<string, unknown>) => ({
      flush: jest.fn(async () => {
        if (conflict) throw new UniqueConstraintViolationException(new Error('duplicate'))
        record.persisted = true
      }),
    })),
    flush: jest.fn(async () => undefined),
  }
  findOne.mockImplementation(async (_em, entity) => {
    if (entity === CarrierLabelPurchaseAttempt) return existing
    return null
  })
  return { em, createShipment, markPrinted, markFailed, selectInput }
}

describe('label purchase', () => {
  beforeEach(() => {
    findOne.mockReset()
  })

  it('purchases once for the request id and reuses that input', async () => {
    const deps = createDeps(null)
    const result = await purchaseLabelForPackingEvent(event, {
      em: deps.em as never,
      selectInput: deps.selectInput,
      createShipment: deps.createShipment,
      markPrinted: deps.markPrinted,
      markFailed: deps.markFailed,
    })
    expect(result).toBe('purchased')
    expect(deps.createShipment).toHaveBeenCalledTimes(1)
    expect(deps.createShipment).toHaveBeenCalledWith(expect.objectContaining({
      providerKey: 'mock_carrier',
      orderId: event.salesOrderId,
      idempotencyKey: `label:${event.packingTaskId}:${event.labelRequestId}`,
      organizationId: event.organizationId,
      tenantId: event.tenantId,
    }))
    expect(deps.markPrinted).toHaveBeenCalledWith(event)
    expect(deps.markFailed).not.toHaveBeenCalled()
    const claim = deps.em.create.mock.results[0]?.value as { outcome: string; shipmentId: string; requestInput: unknown }
    expect(claim.outcome).toBe('completed')
    expect(claim.shipmentId).toBe('shipment-1')
    expect(claim.requestInput).toEqual(expect.objectContaining({ providerKey: 'mock_carrier', orderId: event.salesOrderId }))
  })

  it('does not start a second purchase while a claim is in flight or already finished', async () => {
    const claimed = createDeps({ outcome: 'claimed', shipmentId: null })
    await expect(purchaseLabelForPackingEvent(event, {
      em: claimed.em as never,
      selectInput: claimed.selectInput,
      createShipment: claimed.createShipment,
      markPrinted: claimed.markPrinted,
      markFailed: claimed.markFailed,
    })).resolves.toBe('pending')
    expect(claimed.createShipment).not.toHaveBeenCalled()

    const completed = createDeps({ outcome: 'completed', shipmentId: 'shipment-1' })
    await expect(purchaseLabelForPackingEvent(event, {
      em: completed.em as never,
      selectInput: completed.selectInput,
      createShipment: completed.createShipment,
      markPrinted: completed.markPrinted,
      markFailed: completed.markFailed,
    })).resolves.toBe('purchased')
    expect(completed.createShipment).not.toHaveBeenCalled()
    expect(completed.markPrinted).toHaveBeenCalledWith(event)

    const raced = createDeps(null, true)
    await expect(purchaseLabelForPackingEvent(event, {
      em: raced.em as never,
      selectInput: raced.selectInput,
      createShipment: raced.createShipment,
      markPrinted: raced.markPrinted,
      markFailed: raced.markFailed,
    })).resolves.toBe('pending')
    expect(raced.createShipment).not.toHaveBeenCalled()
  })

  it('marks failed only when the carrier confirms no purchase', async () => {
    const declined = createDeps(null)
    declined.selectInput.mockResolvedValue({ kind: 'declined' })
    await expect(purchaseLabelForPackingEvent(event, {
      em: declined.em as never,
      selectInput: declined.selectInput,
      createShipment: declined.createShipment,
      markPrinted: declined.markPrinted,
      markFailed: declined.markFailed,
    })).resolves.toBe('declined')
    expect(declined.createShipment).not.toHaveBeenCalled()
    expect(declined.markFailed).toHaveBeenCalledWith(event)

    const confirmed = createDeps(null)
    confirmed.createShipment.mockRejectedValue(new LabelPurchaseDeclinedError())
    await expect(purchaseLabelForPackingEvent(event, {
      em: confirmed.em as never,
      selectInput: confirmed.selectInput,
      createShipment: confirmed.createShipment,
      markPrinted: confirmed.markPrinted,
      markFailed: confirmed.markFailed,
    })).resolves.toBe('declined')
    expect(confirmed.markFailed).toHaveBeenCalledTimes(1)
    expect(confirmed.em.create.mock.results[0]?.value.outcome).toBe('declined')
  })

  it('keeps an ambiguous or conflicting attempt pending without another purchase', async () => {
    const ambiguous = createDeps(null)
    ambiguous.createShipment.mockRejectedValue(new Error('socket timeout'))
    await expect(purchaseLabelForPackingEvent(event, {
      em: ambiguous.em as never,
      selectInput: ambiguous.selectInput,
      createShipment: ambiguous.createShipment,
      markPrinted: ambiguous.markPrinted,
      markFailed: ambiguous.markFailed,
    })).resolves.toBe('pending')
    expect(ambiguous.markFailed).not.toHaveBeenCalled()
    expect(ambiguous.markPrinted).not.toHaveBeenCalled()
    expect(ambiguous.em.create.mock.results[0]?.value.outcome).toBe('ambiguous')

    const conflict = createDeps(null)
    conflict.createShipment.mockRejectedValue(new ShipmentIdempotencyConflictError('label'))
    await expect(purchaseLabelForPackingEvent(event, {
      em: conflict.em as never,
      selectInput: conflict.selectInput,
      createShipment: conflict.createShipment,
      markPrinted: conflict.markPrinted,
      markFailed: conflict.markFailed,
    })).resolves.toBe('pending')
    expect(conflict.markFailed).not.toHaveBeenCalled()
    expect(conflict.em.create.mock.results[0]?.value.outcome).toBe('claimed')
  })

  it('builds one request from snapshots and declines only when no carrier is registered', () => {
    const ready = labelPurchaseInputFromSnapshots({
      salesOrderId: event.salesOrderId,
      shippingAddress: { country: 'PL', postalCode: '30-001', city: 'Krakow', addressLine1: '2 Street' },
      shippingMethod: {
        providerKey: 'mock_carrier',
        serviceLevel: 'standard',
        packages: [{ weightKg: 1, lengthCm: 10, widthCm: 10, heightCm: 10 }],
      },
      warehouseAddress: { country: 'PL', postalCode: '00-001', city: 'Warsaw', addressLine1: '1 Dock' },
      adapterKeys: ['mock_carrier'],
    })
    expect(ready).toMatchObject({ kind: 'ready', input: { providerKey: 'mock_carrier', orderId: event.salesOrderId } })

    const incomplete = labelPurchaseInputFromSnapshots({
      salesOrderId: event.salesOrderId,
      shippingAddress: { city: 'Krakow' },
      shippingMethod: null,
      warehouseAddress: null,
      adapterKeys: ['mock_carrier'],
    })
    expect(incomplete).toEqual({ kind: 'unavailable' })

    const noCarrier = labelPurchaseInputFromSnapshots({
      salesOrderId: event.salesOrderId,
      shippingAddress: { country: 'PL', postalCode: '30-001', city: 'Krakow', addressLine1: '2 Street' },
      shippingMethod: {
        serviceCode: 'standard',
        packages: [{ weightKg: 1, lengthCm: 10, widthCm: 10, heightCm: 10 }],
      },
      warehouseAddress: { country: 'PL', postalCode: '00-001', city: 'Warsaw', addressLine1: '1 Dock' },
      adapterKeys: [],
    })
    expect(noCarrier).toEqual({ kind: 'declined' })
  })
})
