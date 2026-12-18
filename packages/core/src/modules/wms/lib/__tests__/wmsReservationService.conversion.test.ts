/** @jest-environment node */
import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { WmsReservationService } from '../wmsReservationService'
import { InventoryReservation, ProductInventoryProfile, Warehouse } from '../../data/entities'

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '22222222-2222-4222-8222-222222222223'
const WAREHOUSE_A = '55555555-5555-4555-8555-555555555551'
const WAREHOUSE_B = '55555555-5555-4555-8555-555555555552'
const PRODUCT_ID = '88888888-8888-4888-8888-888888888888'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const VARIANT_TWO = '77777777-7777-4777-8777-777777777778'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ROW_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const ROW_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'

type Row = Record<string, unknown>

function createEm(options: { warehouseRows?: Row[] } = {}) {
  const execute = jest.fn(async (sql: string) => {
    if (sql.includes('catalog_product_variants')) return []
    if (sql.includes('wms_inventory_balances')) return options.warehouseRows ?? [{ warehouse_id: WAREHOUSE_A }]
    return []
  })
  const em: Row = {
    findOne: jest.fn(),
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, payload: Row) => ({ ...payload })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    execute,
  }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(em))
  return em
}

function createCtx(em: Row) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  } as unknown as CommandRuntimeContext
}

function demandLockKey(variantId: string): string {
  return `wms:inventory-reservation-demand:${ORG}:order:${ORDER_ID}:${variantId}`
}

describe('WmsReservationService.lockOrderDemandInTransaction', () => {
  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  function mockStore(held: Row[]) {
    findWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: Row) => {
      if (entity === Warehouse) {
        const ids = ((where.id as { $in: string[] }).$in ?? []) as string[]
        return ids.map((id) => ({ id, tenantId: TENANT, organizationId: ORG }))
      }
      if (entity === ProductInventoryProfile) return []
      if (entity === InventoryReservation) return held.filter((row) => row.catalogVariantId === where.catalogVariantId)
      return []
    })
  }

  it('locks the candidate warehouses by id, then the demand locks in variant order, then reads the order quantity per variant', async () => {
    const service = new WmsReservationService()
    const em = createEm({ warehouseRows: [{ warehouse_id: WAREHOUSE_B }, { warehouse_id: WAREHOUSE_A }] })
    mockStore([
      { id: ROW_A, catalogVariantId: VARIANT_ID, quantity: '2' },
      { id: ROW_B, catalogVariantId: VARIANT_ID, quantity: '1.5' },
    ])

    const held = await service.lockOrderDemandInTransaction(em as never, createCtx(em), {
      scope: { tenantId: TENANT, organizationId: ORG },
      orderId: ORDER_ID,
      lines: [
        { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_TWO },
        { catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID },
      ],
      warehouseIds: [WAREHOUSE_A, WAREHOUSE_B],
    })

    expect(held).toEqual(new Map([[VARIANT_ID, 3.5], [VARIANT_TWO, 0]]))
    const execute = em.execute as jest.Mock
    const lockCalls = execute.mock.calls.filter(([sql]) => String(sql).includes('pg_advisory_xact_lock'))
    expect(lockCalls.map(([, params]) => params)).toEqual([[demandLockKey(VARIANT_ID)], [demandLockKey(VARIANT_TWO)]])
    const warehouseCandidates = execute.mock.calls.find(([sql]) => String(sql).includes('wms_inventory_balances'))
    expect(warehouseCandidates?.[1]).toEqual(expect.arrayContaining([WAREHOUSE_A, WAREHOUSE_B]))

    const warehouseLockIndex = findWithDecryption.mock.calls.findIndex(([, entity]) => entity === Warehouse)
    expect(findWithDecryption.mock.calls[warehouseLockIndex][3]).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' } })
    const warehouseLockOrder = findWithDecryption.mock.invocationCallOrder[warehouseLockIndex]
    const firstDemandLockOrder = execute.mock.invocationCallOrder[execute.mock.calls.findIndex(([sql]) => String(sql).includes('pg_advisory_xact_lock'))]
    const firstHeldReadIndex = findWithDecryption.mock.calls.findIndex(([, entity]) => entity === InventoryReservation)
    expect(warehouseLockOrder).toBeLessThan(firstDemandLockOrder)
    expect(firstDemandLockOrder).toBeLessThan(findWithDecryption.mock.invocationCallOrder[firstHeldReadIndex])
    expect(findWithDecryption.mock.calls[firstHeldReadIndex][2]).toEqual(
      expect.objectContaining({ tenantId: TENANT, organizationId: ORG, sourceType: 'order', sourceId: ORDER_ID, status: 'active' }),
    )
  })

  it('takes no lock for a hold without stock-managed lines', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    mockStore([])

    const held = await service.lockOrderDemandInTransaction(em as never, createCtx(em), {
      scope: { tenantId: TENANT, organizationId: ORG },
      orderId: ORDER_ID,
      lines: [],
    })

    expect(held.size).toBe(0)
    expect(em.execute).not.toHaveBeenCalled()
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('refuses a scope outside the caller context', async () => {
    const service = new WmsReservationService()
    const em = createEm()

    await expect(
      service.lockOrderDemandInTransaction(em as never, createCtx(em), {
        scope: { tenantId: TENANT, organizationId: OTHER_ORG },
        orderId: ORDER_ID,
        lines: [{ catalogProductId: PRODUCT_ID, catalogVariantId: VARIANT_ID }],
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(em.execute).not.toHaveBeenCalled()
  })
})

describe('WmsReservationService.findReservationsByIds', () => {
  beforeEach(() => {
    findWithDecryption.mockReset()
  })

  it('reads only the input scope and returns the rows in the order of the ids', async () => {
    const service = new WmsReservationService()
    const em = createEm()
    findWithDecryption.mockResolvedValue([{ id: ROW_B }, { id: ROW_A }])

    const rows = await service.findReservationsByIds(em as never, createCtx(em), {
      tenantId: TENANT,
      organizationId: ORG,
      ids: [ROW_A, ROW_B],
    })

    expect(rows.map((row) => row.id)).toEqual([ROW_A, ROW_B])
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      InventoryReservation,
      { id: { $in: [ROW_A, ROW_B] }, tenantId: TENANT, organizationId: ORG, deletedAt: null },
      undefined,
      { tenantId: TENANT, organizationId: ORG },
    )
  })

  it('reads nothing for an empty id list and refuses another organization', async () => {
    const service = new WmsReservationService()
    const em = createEm()

    await expect(
      service.findReservationsByIds(em as never, createCtx(em), { tenantId: TENANT, organizationId: ORG, ids: [] }),
    ).resolves.toEqual([])
    await expect(
      service.findReservationsByIds(em as never, createCtx(em), { tenantId: TENANT, organizationId: OTHER_ORG, ids: [ROW_A] }),
    ).rejects.toMatchObject({ status: 403 })
    expect(findWithDecryption).not.toHaveBeenCalled()
  })
})
