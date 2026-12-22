/** @jest-environment node */

import { SalesShipment, SalesShipmentItem } from '../../data/entities'
import { loadShippedQuantityByLine } from '../shipments/snapshots'
import { isActiveShipmentStatus, isDispatchedShipmentStatus } from '../shipments/status'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const mockedFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1' }

describe('shipment status predicates (issue #3530)', () => {
  it.each([
    ['pending', true],
    ['packed', true],
    ['shipped', true],
    ['in_transit', true],
    ['delivered', true],
    ['returned', true],
    ['custom_carrier_state', true],
    [null, true],
    [undefined, true],
    ['', true],
    ['   ', true],
    ['canceled', false],
    ['cancelled', false],
    [' CANCELED ', false],
    ['Cancelled', false],
  ])('isActiveShipmentStatus(%p) === %p', (status, expected) => {
    expect(isActiveShipmentStatus(status)).toBe(expected)
  })

  it.each([
    ['pending', false],
    ['packed', false],
    [' Pending ', false],
    ['PACKED', false],
    ['canceled', false],
    ['cancelled', false],
    [' CANCELED ', false],
    ['Cancelled', false],
    ['shipped', true],
    ['in_transit', true],
    ['delivered', true],
    ['returned', true],
    ['custom_carrier_state', true],
    [null, true],
    [undefined, true],
    ['', true],
  ])('isDispatchedShipmentStatus(%p) === %p', (status, expected) => {
    expect(isDispatchedShipmentStatus(status)).toBe(expected)
  })
})

describe('loadShippedQuantityByLine status filtering (issue #3530)', () => {
  const em = {} as never

  beforeEach(() => {
    mockedFind.mockReset()
  })

  it('excludes canceled, cancelled, pending, and packed shipments by default', async () => {
    mockedFind
      .mockResolvedValueOnce([
        { id: 's-canceled', status: 'canceled' },
        { id: 's-cancelled', status: 'cancelled' },
        { id: 's-pending', status: 'pending' },
        { id: 's-packed', status: 'packed' },
        { id: 's-shipped', status: 'shipped' },
        { id: 's-transit', status: 'in_transit' },
        { id: 's-delivered', status: 'delivered' },
        { id: 's-returned', status: 'returned' },
        { id: 's-null', status: null },
      ] as never)
      .mockResolvedValueOnce([
        { shipment: { id: 's-shipped' }, orderLine: { id: 'l1' }, quantity: '2' },
        { shipment: { id: 's-transit' }, orderLine: { id: 'l1' }, quantity: '3' },
        { shipment: { id: 's-delivered' }, orderLine: { id: 'l1' }, quantity: '1' },
        { shipment: { id: 's-returned' }, orderLine: { id: 'l1' }, quantity: '1' },
        { shipment: { id: 's-null' }, orderLine: { id: 'l2' }, quantity: '4' },
      ] as never)

    const result = await loadShippedQuantityByLine(em, 'order-1', SCOPE)

    expect(mockedFind).toHaveBeenNthCalledWith(
      1,
      em,
      SalesShipment,
      { order: 'order-1', deletedAt: null },
      {},
      SCOPE,
    )
    expect(mockedFind).toHaveBeenNthCalledWith(
      2,
      em,
      SalesShipmentItem,
      { shipment: { $in: ['s-shipped', 's-transit', 's-delivered', 's-returned', 's-null'] } },
      {},
      SCOPE,
    )
    expect(result.get('l1')).toBe(7)
    expect(result.get('l2')).toBe(4)
  })

  it('skips querying shipment items when only canceled or undispatched shipments exist', async () => {
    mockedFind.mockResolvedValueOnce([
      { id: 's-canceled', status: 'canceled' },
      { id: 's-pending', status: 'pending' },
      { id: 's-packed', status: 'packed' },
    ] as never)

    const result = await loadShippedQuantityByLine(em, 'order-1', SCOPE)

    expect(result.size).toBe(0)
    expect(mockedFind).toHaveBeenCalledTimes(1)
  })

  it('includes pending and packed while excluding canceled when includeUndispatched is true', async () => {
    mockedFind
      .mockResolvedValueOnce([
        { id: 's-canceled', status: ' Canceled ' },
        { id: 's-cancelled', status: 'cancelled' },
        { id: 's-pending', status: 'pending' },
        { id: 's-packed', status: 'packed' },
        { id: 's-shipped', status: 'shipped' },
      ] as never)
      .mockResolvedValueOnce([
        { shipment: { id: 's-pending' }, orderLine: { id: 'l1' }, quantity: '2' },
        { shipment: { id: 's-packed' }, orderLine: { id: 'l1' }, quantity: '1' },
        { shipment: { id: 's-shipped' }, orderLine: { id: 'l1' }, quantity: '3' },
      ] as never)

    const result = await loadShippedQuantityByLine(em, 'order-1', SCOPE, {
      includeUndispatched: true,
    })

    expect(mockedFind).toHaveBeenNthCalledWith(
      2,
      em,
      SalesShipmentItem,
      { shipment: { $in: ['s-pending', 's-packed', 's-shipped'] } },
      {},
      SCOPE,
    )
    expect(result.get('l1')).toBe(6)
  })
})
