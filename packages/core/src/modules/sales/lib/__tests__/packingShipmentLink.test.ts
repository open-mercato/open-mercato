/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrder, SalesOrderLine, SalesShipment, SalesShipmentItem } from '../../data/entities'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { linkShipmentForCompletedPacking, type PackingCommandExecutor } from '../packingShipmentLink'

jest.mock('@open-mercato/shared/lib/commands/registry', () => ({
  commandRegistry: { load: jest.fn() },
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'
const TASK_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT = '55555555-5555-4555-8555-555555555555'
const LINE_ID = '66666666-6666-4666-8666-666666666666'
const SHIPMENT_ID = '77777777-7777-4777-8777-777777777777'
const SHIPMENT_B = '88888888-8888-4888-8888-888888888888'
const ORDER_VERSION = '2026-12-04T00:00:00.000Z'
const SHIPMENT_VERSION = '2026-12-04T01:00:00.000Z'

const findOne = findOneWithDecryption as jest.Mock
const findMany = findWithDecryption as jest.Mock

function event(quantity = '2') {
  return {
    packingTaskId: TASK_ID,
    salesOrderId: ORDER_ID,
    tenantId: TENANT,
    organizationId: ORG,
    lines: [{ catalogVariantId: VARIANT, quantity }],
  }
}

function line(id = LINE_ID, quantity = '5') {
  return {
    id,
    productVariantId: VARIANT,
    quantity,
    serviceId: null,
    deletedAt: null,
  }
}

function shipment(id: string, wmsPackingTaskId: string | null, updatedAt = SHIPMENT_VERSION) {
  return { id, wmsPackingTaskId, updatedAt: new Date(updatedAt), deletedAt: null }
}

function item(shipmentId: string, quantity: string, orderLineId = LINE_ID) {
  return { shipment: { id: shipmentId }, orderLine: { id: orderLineId }, quantity }
}

function graph(options: {
  lines?: ReturnType<typeof line>[]
  shipments?: ReturnType<typeof shipment>[]
  items?: ReturnType<typeof item>[]
}) {
  findOne.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === SalesOrder) return { id: ORDER_ID, updatedAt: new Date(ORDER_VERSION), deletedAt: null }
    return null
  })
  findMany.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity === SalesOrderLine) return options.lines ?? [line()]
    if (entity === SalesShipment) return options.shipments ?? []
    if (entity === SalesShipmentItem) return options.items ?? []
    return []
  })
}

function calls(execute: jest.Mock, commandId: string) {
  return execute.mock.calls.filter(([id]) => id === commandId)
}

describe('linkShipmentForCompletedPacking', () => {
  const em = { fork: jest.fn() }
  const ctx = { resolve: (name: string) => (name === 'em' ? em : null) }

  beforeEach(() => {
    em.fork.mockReturnValue(em)
    findOne.mockReset()
    findMany.mockReset()
    ;(commandRegistry.load as jest.Mock).mockReset()
  })

  it('no-ops when the WMS link command is absent', async () => {
    ;(commandRegistry.load as jest.Mock).mockResolvedValue(null)
    await linkShipmentForCompletedPacking(event(), ctx)
    expect(findOne).not.toHaveBeenCalled()
    expect(commandRegistry.load).toHaveBeenCalledWith('wms.packing-tasks.link-shipment')
  })

  it('no-ops when loading the WMS link command throws', async () => {
    ;(commandRegistry.load as jest.Mock).mockRejectedValue(new Error('module absent'))
    await linkShipmentForCompletedPacking(event(), ctx)
    expect(findOne).not.toHaveBeenCalled()
  })

  it('creates one shipment and links it when nothing matches', async () => {
    graph({})
    const execute = jest.fn<ReturnType<PackingCommandExecutor>, Parameters<PackingCommandExecutor>>(async (commandId) => {
      if (commandId === 'wms.packing-tasks.shipment-links') return { salesShipmentId: null, occupiedShipmentIds: [] }
      if (commandId === 'sales.shipments.create-for-packing') return { shipmentId: SHIPMENT_ID }
      return { ok: true }
    })

    await linkShipmentForCompletedPacking(event(), ctx, execute)

    expect(calls(execute, 'sales.shipments.create-for-packing')).toEqual([
      [
        'sales.shipments.create-for-packing',
        expect.objectContaining({
          orderId: ORDER_ID,
          packingTaskId: TASK_ID,
          expectedUpdatedAt: ORDER_VERSION,
          items: [{ orderLineId: LINE_ID, quantity: '2' }],
        }),
      ],
    ])
    expect(calls(execute, 'wms.packing-tasks.link-shipment')).toEqual([
      [
        'wms.packing-tasks.link-shipment',
        expect.objectContaining({ id: TASK_ID, salesShipmentId: SHIPMENT_ID }),
      ],
    ])
    expect(calls(execute, 'sales.shipments.claim-for-packing')).toHaveLength(0)
  })

  it('links the owned shipment again and does not create a second one', async () => {
    graph({
      shipments: [shipment(SHIPMENT_ID, TASK_ID)],
      items: [item(SHIPMENT_ID, '2')],
    })
    const execute = jest.fn(async (commandId: string) => {
      if (commandId === 'wms.packing-tasks.shipment-links') return { salesShipmentId: null, occupiedShipmentIds: [] }
      return { ok: true }
    })

    await linkShipmentForCompletedPacking(event(), ctx, execute)

    expect(calls(execute, 'wms.packing-tasks.link-shipment')).toHaveLength(1)
    expect(calls(execute, 'sales.shipments.create-for-packing')).toHaveLength(0)
    expect(calls(execute, 'sales.shipments.claim-for-packing')).toHaveLength(0)
  })

  it('stops when the packing task is already linked', async () => {
    const execute = jest.fn(async (commandId: string) => {
      if (commandId === 'wms.packing-tasks.shipment-links') {
        return { salesShipmentId: SHIPMENT_ID, occupiedShipmentIds: [] }
      }
      return { ok: true }
    })

    await linkShipmentForCompletedPacking(event(), ctx, execute)

    expect(findOne).not.toHaveBeenCalled()
    expect(calls(execute, 'wms.packing-tasks.link-shipment')[0][1]).toMatchObject({ salesShipmentId: SHIPMENT_ID })
    expect(calls(execute, 'sales.shipments.create-for-packing')).toHaveLength(0)
  })

  it('claims the one matching hand-created shipment without raising fulfilled quantity again', async () => {
    graph({
      shipments: [shipment(SHIPMENT_ID, null)],
      items: [item(SHIPMENT_ID, '2')],
    })
    const execute = jest.fn(async (commandId: string) => {
      if (commandId === 'wms.packing-tasks.shipment-links') return { salesShipmentId: null, occupiedShipmentIds: [] }
      return { ok: true }
    })

    await linkShipmentForCompletedPacking(event(), ctx, execute)

    expect(calls(execute, 'sales.shipments.claim-for-packing')).toEqual([
      [
        'sales.shipments.claim-for-packing',
        expect.objectContaining({
          shipmentId: SHIPMENT_ID,
          packingTaskId: TASK_ID,
          expectedUpdatedAt: SHIPMENT_VERSION,
        }),
      ],
    ])
    expect(calls(execute, 'sales.shipments.create-for-packing')).toHaveLength(0)
  })

  it('records ambiguous_shipment when two hand-created shipments match', async () => {
    graph({
      shipments: [shipment(SHIPMENT_ID, null), shipment(SHIPMENT_B, null)],
      items: [item(SHIPMENT_ID, '2'), item(SHIPMENT_B, '2')],
    })
    const execute = jest.fn(async (commandId: string) => {
      if (commandId === 'wms.packing-tasks.shipment-links') return { salesShipmentId: null, occupiedShipmentIds: [] }
      return { ok: true }
    })

    await linkShipmentForCompletedPacking(event(), ctx, execute)

    expect(calls(execute, 'wms.packing-tasks.record-link-block')[0][1]).toMatchObject({
      reason: 'ambiguous_shipment',
    })
    expect(calls(execute, 'sales.shipments.create-for-packing')).toHaveLength(0)
    expect(calls(execute, 'sales.shipments.claim-for-packing')).toHaveLength(0)
  })

  it('records quantity_exceeds_remaining when the packed quantity does not fit', async () => {
    graph({ lines: [line(LINE_ID, '1')] })
    const execute = jest.fn(async (commandId: string) => {
      if (commandId === 'wms.packing-tasks.shipment-links') return { salesShipmentId: null, occupiedShipmentIds: [] }
      return { ok: true }
    })

    await linkShipmentForCompletedPacking(event('2'), ctx, execute)

    expect(calls(execute, 'wms.packing-tasks.record-link-block')[0][1]).toMatchObject({
      reason: 'quantity_exceeds_remaining',
    })
    expect(calls(execute, 'sales.shipments.create-for-packing')).toHaveLength(0)
  })

  it('drops a shipment that another packing task already owns and creates a replacement on the next pass', async () => {
    graph({
      lines: [line(LINE_ID, '4')],
      shipments: [shipment(SHIPMENT_ID, null)],
      items: [item(SHIPMENT_ID, '2')],
    })
    const execute = jest.fn(async (commandId: string) => {
      if (commandId === 'wms.packing-tasks.shipment-links') return { salesShipmentId: null, occupiedShipmentIds: [] }
      if (commandId === 'sales.shipments.claim-for-packing') {
        throw new CrudHttpError(409, { error: 'shipment_already_linked' })
      }
      if (commandId === 'sales.shipments.create-for-packing') return { shipmentId: SHIPMENT_B }
      return { ok: true }
    })

    await linkShipmentForCompletedPacking(event(), ctx, execute)

    expect(calls(execute, 'sales.shipments.claim-for-packing')).toHaveLength(1)
    expect(calls(execute, 'sales.shipments.create-for-packing')).toHaveLength(1)
  })

  it('reruns a stale claim without dropping the shipment', async () => {
    graph({
      shipments: [shipment(SHIPMENT_ID, null, SHIPMENT_VERSION)],
      items: [item(SHIPMENT_ID, '2')],
    })
    let claims = 0
    const execute = jest.fn(async (commandId: string) => {
      if (commandId === 'wms.packing-tasks.shipment-links') return { salesShipmentId: null, occupiedShipmentIds: [] }
      if (commandId === 'sales.shipments.claim-for-packing') {
        claims += 1
        if (claims === 1) {
          throw new CrudHttpError(409, {
            error: 'Record changed',
            code: OPTIMISTIC_LOCK_CONFLICT_CODE,
            currentUpdatedAt: '2026-12-04T02:00:00.000Z',
            expectedUpdatedAt: SHIPMENT_VERSION,
          })
        }
      }
      return { ok: true }
    })

    await linkShipmentForCompletedPacking(event(), ctx, execute)

    expect(claims).toBe(2)
    expect(calls(execute, 'sales.shipments.create-for-packing')).toHaveLength(0)
    expect(calls(execute, 'wms.packing-tasks.link-shipment')).toHaveLength(1)
  })
})
