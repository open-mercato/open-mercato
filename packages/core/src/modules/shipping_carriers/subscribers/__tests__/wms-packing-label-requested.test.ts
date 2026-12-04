/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import handle, { metadata } from '../wms-packing-label-requested'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
}))

const event = {
  packingTaskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  labelRequestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  salesOrderId: '99999999-9999-4999-8999-999999999999',
  salesShipmentId: '77777777-7777-4777-8777-777777777777',
  warehouseId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

describe('shipping_carriers label subscriber', () => {
  beforeEach(() => {
    commandRegistry.clear()
  })

  it('declares the packing label event', () => {
    expect(metadata).toEqual({
      event: 'wms.packing.label_requested',
      persistent: true,
      id: 'shipping_carriers:wms-packing-label-requested',
    })
  })

  it('no-ops when the packing label commands are absent', async () => {
    const resolve = jest.fn(() => {
      throw new Error('should not resolve')
    })
    await handle(event, { resolve })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('no-ops when the shipping service is absent', async () => {
    commandRegistry.register({
      id: 'wms.packing-tasks.mark-label-printed',
      isUndoable: false,
      execute: jest.fn(async () => ({ ok: true })),
    })
    commandRegistry.register({
      id: 'wms.packing-tasks.mark-label-failed',
      isUndoable: false,
      execute: jest.fn(async () => ({ ok: true })),
    })
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return { fork: () => ({}) }
      throw new Error(`missing ${name}`)
    })
    await handle(event, { resolve })
    expect(resolve).toHaveBeenCalledWith('shippingCarrierService')
  })
})
