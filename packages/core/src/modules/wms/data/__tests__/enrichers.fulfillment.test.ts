/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { PackingTask, PackingTaskLine, PickTask, PickWave } from '../entities'
import { enrichers } from '../enrichers'

const findWithDecryptionMock = jest.mocked(findWithDecryption)

describe('wms sales order fulfillment enricher', () => {
  const enricher = enrichers.find((candidate) => candidate.id === 'wms.sales-order-fulfillment')

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('stays off the list cache because it reads live WMS rows', () => {
    expect(enricher).toBeDefined()
    expect(enricher?.cacheableOnListHit).toBe(false)
    expect(enricher?.cache).toBeUndefined()
    expect(enricher?.priority).toBeLessThan(
      enrichers.find((candidate) => candidate.id === 'wms.sales-order-inventory')?.priority ?? 0,
    )
  })

  it('adds only fulfillmentSummary and leaves sales columns and earlier _wms fields in place', async () => {
    findWithDecryptionMock.mockImplementation(async (_em, entity) => {
      if (entity === PickTask) {
        return [
          {
            id: 'pick-1',
            salesOrderId: 'order-1',
            status: 'done',
            quantityPicked: '3',
            pickWave: { id: 'wave-1' },
          },
          {
            id: 'pick-cancelled',
            salesOrderId: 'order-1',
            status: 'cancelled',
            quantityPicked: '8',
            pickWave: { id: 'wave-1' },
          },
        ] as never
      }
      if (entity === PackingTask) {
        return [
          {
            id: 'pack-1',
            salesOrderId: 'order-1',
            status: 'done',
            pickWave: { id: 'wave-1' },
          },
        ] as never
      }
      if (entity === PickWave) {
        return [{ id: 'wave-1', status: 'in_progress' }] as never
      }
      if (entity === PackingTaskLine) {
        return [{ packingTask: { id: 'pack-1' }, quantityPacked: '2' }] as never
      }
      return [] as never
    })

    const context = {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      em: { fork: () => ({}) },
    }
    const [enriched] = await enricher!.enrichMany!(
      [
        {
          id: 'order-1',
          status: 'confirmed',
          number: 'SO-1',
          _wms: { assignedWarehouseId: 'wh-1' },
        },
        { id: 'order-2', status: 'confirmed', number: 'SO-2' },
      ],
      context as never,
    )
    const second = (
      await enricher!.enrichMany!(
        [
          {
            id: 'order-1',
            status: 'confirmed',
            number: 'SO-1',
            _wms: { assignedWarehouseId: 'wh-1' },
          },
          { id: 'order-2', status: 'confirmed', number: 'SO-2' },
        ],
        context as never,
      )
    )[1]

    expect(enriched).toMatchObject({
      id: 'order-1',
      status: 'confirmed',
      number: 'SO-1',
      _wms: {
        assignedWarehouseId: 'wh-1',
        fulfillmentSummary: {
          waveStatus: 'in_progress',
          pickedQuantity: '3',
          packedQuantity: '2',
          shippedQuantity: '0',
        },
      },
    })
    expect(second).toMatchObject({
      id: 'order-2',
      status: 'confirmed',
      number: 'SO-2',
      _wms: {
        fulfillmentSummary: {
          waveStatus: null,
          pickedQuantity: '0',
          packedQuantity: '0',
          shippedQuantity: '0',
        },
      },
    })
    expect(Object.keys((second as { _wms: object })._wms)).toEqual(['fulfillmentSummary'])
  })
})
