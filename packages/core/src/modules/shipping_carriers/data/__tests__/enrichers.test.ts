/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

import { applyResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-runner'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { resetEnricherPresenceStateForTests } from '@open-mercato/shared/lib/crud/enricher-presence'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { enrichers, salesShipmentCarrierEnricher } from '../enrichers'

const findWithDecryptionMock = jest.mocked(findWithDecryption)

describe('shipping_carriers.sales-shipment-carrier presenceGuard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetEnricherPresenceStateForTests()
    registerResponseEnrichers([{ moduleId: 'shipping_carriers', enrichers }])
  })

  afterAll(() => {
    registerResponseEnrichers([])
    resetEnricherPresenceStateForTests()
  })

  it('declares presenceGuard on carrier_shipments without emptyValue', () => {
    expect(salesShipmentCarrierEnricher.presenceGuard).toEqual({
      tables: ['carrier_shipments'],
    })
  })

  it('leaves records unmodified with 1 cold probe and 0 warm probes on empty scope', async () => {
    const store = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
      set: jest.fn(async (key: string, value: unknown) => {
        store.set(key, value)
      }),
      delete: jest.fn(async (key: string) => {
        store.delete(key)
      }),
    }
    const execute = jest.fn(async () => [{ t_0: false }])
    const ctx = {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-1',
      em: { getConnection: () => ({ execute }) },
      container: { resolve: (name: string) => (name === 'cache' ? cache : undefined) },
    }

    const cold = await applyResponseEnrichers([{ id: 'ship-1', order_id: 'order-1' }], 'sales.shipment', ctx)
    expect(cold.items).toEqual([{ id: 'ship-1', order_id: 'order-1' }])
    expect(cold._meta.enrichedBy).toEqual(['shipping_carriers.sales-shipment-carrier'])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()

    const warm = await applyResponseEnrichers([{ id: 'ship-2', order_id: 'order-2' }], 'sales.shipment', ctx)
    expect(warm.items).toEqual([{ id: 'ship-2', order_id: 'order-2' }])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('hydrates _carrier when presence probe returns true', async () => {
    const store = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
      set: jest.fn(async (key: string, value: unknown) => {
        store.set(key, value)
      }),
      delete: jest.fn(async (key: string) => {
        store.delete(key)
      }),
    }
    const execute = jest.fn(async () => [{ t_0: true }])
    findWithDecryptionMock.mockResolvedValueOnce([
      {
        id: 'cs-1',
        orderId: 'order-1',
        providerKey: 'mock_carrier',
        trackingNumber: 'TRK-1',
        unifiedStatus: 'label_created',
      } as never,
    ])
    const ctx = {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-1',
      em: { getConnection: () => ({ execute }) },
      container: { resolve: (name: string) => (name === 'cache' ? cache : undefined) },
    }

    const res = await applyResponseEnrichers([{ id: 'ship-1', order_id: 'order-1' }], 'sales.shipment', ctx)
    expect(res.items[0]).toMatchObject({
      id: 'ship-1',
      _carrier: {
        shipmentId: 'cs-1',
        providerKey: 'mock_carrier',
        trackingNumber: 'TRK-1',
        status: 'label_created',
      },
    })
    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
  })
})
