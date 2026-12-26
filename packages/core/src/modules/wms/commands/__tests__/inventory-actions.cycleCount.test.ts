/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { emitWmsEvent } from '../../events'
import { buildCycleCountIdempotencyKey } from '../../lib/inventoryIdempotency'
import {
  InventoryBalance,
  InventoryMovement,
  Warehouse,
  WarehouseLocation,
} from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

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
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const LOCATION_ID = '66666666-6666-4666-8666-666666666666'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const REFERENCE_ID = '88888888-8888-4888-8888-888888888888'

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => ({
      id: 'balance-1',
      ...payload,
    })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async () => [{ id: VARIANT_ID }]),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    fork: jest.fn(),
    transactional: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(
    async (cb: (trx: typeof em) => Promise<unknown>) => cb(em),
  )
  return em
}

function createCtx(em: ReturnType<typeof createEm>) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

describe('wms inventory cycle count command', () => {
  beforeAll(async () => {
    await import('../inventory-actions')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset().mockResolvedValue([])
    ;(emitWmsEvent as jest.Mock).mockClear()
    ;(emitCrudSideEffects as jest.Mock).mockClear()
  })

  it('rejects variance commits when autoAdjust is false', async () => {
    const em = createEm()
    const balance = {
      id: 'balance-1',
      tenantId: TENANT,
      organizationId: ORG,
      warehouse: { id: WAREHOUSE_ID },
      location: { id: LOCATION_ID },
      catalogVariantId: VARIANT_ID,
      lot: null,
      serialNumber: null,
      quantityOnHand: '5',
    }

    findWithDecryption.mockImplementation(async (_em, entity) => entity === InventoryBalance && balance ? [balance] : [])
    findOneWithDecryption.mockImplementation((_em, entity) => {
      if (entity === Warehouse) {
        return {
          id: WAREHOUSE_ID,
          tenantId: TENANT,
          organizationId: ORG,
        }
      }
      if (entity === WarehouseLocation) {
        return {
          id: LOCATION_ID,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: WAREHOUSE_ID },
          isActive: true,
        }
      }
      if (entity === InventoryMovement) {
        return null
      }
      return null
    })

    const handler = commandRegistry.get('wms.inventory.cycleCount')
    await expect(
      handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          countedQuantity: 3,
          autoAdjust: false,
          reason: 'cycle_count',
          referenceId: REFERENCE_ID,
          performedBy: USER_ID,
        },
        createCtx(em),
      ),
    ).rejects.toMatchObject({
      status: 422,
      body: { error: 'auto_adjust_required' },
    } satisfies Partial<CrudHttpError>)
  })

  describe('counted stock versus reserved + allocated stock', () => {
    type BalanceFixture = {
      id: string
      tenantId: string
      organizationId: string
      warehouse: { id: string }
      location: { id: string }
      catalogVariantId: string
      lot: null
      serialNumber: null
      quantityOnHand: string
      quantityReserved: string
      quantityAllocated: string
    }

    function buildBalance(onHand: string, reserved: string, allocated = '0'): BalanceFixture {
      return {
        id: 'balance-1',
        tenantId: TENANT,
        organizationId: ORG,
        warehouse: { id: WAREHOUSE_ID },
        location: { id: LOCATION_ID },
        catalogVariantId: VARIANT_ID,
        lot: null,
        serialNumber: null,
        quantityOnHand: onHand,
        quantityReserved: reserved,
        quantityAllocated: allocated,
      }
    }

    function mockLookups(balance: BalanceFixture | null) {
      findWithDecryption.mockImplementation(async (_em, entity) => entity === InventoryBalance && balance ? [balance] : [])
      findOneWithDecryption.mockImplementation((_em, entity) => {
        if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
        if (entity === WarehouseLocation) {
          return { id: LOCATION_ID, tenantId: TENANT, organizationId: ORG, warehouse: { id: WAREHOUSE_ID }, isActive: true }
        }
        return null
      })
    }

    async function runCycleCount(
      em: ReturnType<typeof createEm>,
      countedQuantity: number,
      expectedOnHand?: number | string,
    ) {
      const handler = commandRegistry.get('wms.inventory.cycleCount')
      return handler!.execute!(
        {
          organizationId: ORG,
          tenantId: TENANT,
          warehouseId: WAREHOUSE_ID,
          locationId: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          countedQuantity,
          expectedOnHand,
          autoAdjust: true,
          reason: 'cycle_count',
          referenceId: REFERENCE_ID,
          performedBy: USER_ID,
        },
        createCtx(em),
      ) as Promise<{ adjustmentDelta: string; movementId: string | null }>
    }

    function availableOf(balance: BalanceFixture): number {
      return Number(balance.quantityOnHand) - Number(balance.quantityReserved) - Number(balance.quantityAllocated)
    }

    function persistedMovements(em: ReturnType<typeof createEm>) {
      return em.create.mock.calls.filter(([entity]) => entity === InventoryMovement)
    }

    it('handles a warehouse missing from the requested organization without inspecting a balance', async () => {
      const em = createEm()
      findOneWithDecryption.mockResolvedValue(null)

      await expect(runCycleCount(em, 2, 0)).rejects.toMatchObject({ status: 404 })
      expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
      expect(findOneWithDecryption).toHaveBeenCalledWith(
        em,
        Warehouse,
        { id: WAREHOUSE_ID, organizationId: ORG, tenantId: TENANT, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
        { tenantId: TENANT, organizationId: ORG },
      )
      expect(em.flush).not.toHaveBeenCalled()
    })

    it.each([2, 15])('rejects a stale reviewed zero when the count is %s', async (countedQuantity) => {
      const em = createEm()
      const balance = buildBalance('15.0000', '0')
      mockLookups(balance)

      await expect(runCycleCount(em, countedQuantity, 0)).rejects.toMatchObject({
        status: 409,
        body: { error: 'stale_balance', currentOnHand: '15' },
      } satisfies Partial<CrudHttpError>)

      expect(em.transactional).toHaveBeenCalledTimes(1)
      expect(findWithDecryption).toHaveBeenCalledWith(
        em,
        InventoryBalance,
        {
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: WAREHOUSE_ID,
          location: LOCATION_ID,
          catalogVariantId: VARIANT_ID,
          lot: null,
          $or: [{ serialNumber: null }, { serialNumber: { $re: '^[[:space:]]*$' } }],
          deletedAt: null,
        },
        { limit: 2, lockMode: LockMode.PESSIMISTIC_WRITE },
        { tenantId: TENANT, organizationId: ORG },
      )
      expect(balance.quantityOnHand).toBe('15.0000')
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    })

    it('replays a posted reviewed count without another write or event after the balance changes', async () => {
      const em = createEm()
      const balance = buildBalance('15', '0')
      mockLookups(balance)
      let movement: Record<string, unknown> | undefined
      const findFixture = findOneWithDecryption.getMockImplementation()
      findOneWithDecryption.mockImplementation((...params) => {
        if (params[1] === InventoryMovement) {
          return movement?.idempotencyKey === params[2]?.idempotencyKey ? movement : null
        }
        return findFixture?.(...params)
      })

      const first = await runCycleCount(em, 12, 15)
      const idempotencyKey = buildCycleCountIdempotencyKey({
        referenceId: REFERENCE_ID,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_ID,
        catalogVariantId: VARIANT_ID,
        countedQuantity: 12,
      })
      movement = { id: first.movementId, idempotencyKey, quantity: '-3.0000' }
      balance.quantityOnHand = '18'
      em.flush.mockClear()
      jest.mocked(emitWmsEvent).mockClear()
      jest.mocked(emitCrudSideEffects).mockClear()

      await expect(runCycleCount(em, 12, 15)).resolves.toEqual(first)
      expect(balance.quantityOnHand).toBe('18')
      expect(em.flush).not.toHaveBeenCalled()
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    })

    it('does not create a missing bucket when the reviewed on-hand was nonzero', async () => {
      const em = createEm()
      mockLookups(null)

      await expect(runCycleCount(em, 2, 5)).rejects.toMatchObject({
        status: 409,
        body: { error: 'stale_balance', currentOnHand: '0' },
      })

      const lockedReads = findWithDecryption.mock.calls.flatMap(([, entity], index) =>
        entity === InventoryBalance ? [findWithDecryption.mock.invocationCallOrder[index]] : [],
      )
      expect(lockedReads).toHaveLength(2)
      expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), expect.any(Array))
      const advisoryIndex = em.execute.mock.calls.findIndex(([query]) => String(query).includes('pg_advisory_xact_lock'))
      const advisoryOrder = em.execute.mock.invocationCallOrder[advisoryIndex]
      expect(lockedReads[0]).toBeLessThan(advisoryOrder)
      expect(lockedReads[1]).toBeGreaterThan(advisoryOrder)
      expect(em.create).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
    })

    it('applies the operator-reviewed delta when the locked on-hand matches', async () => {
      const em = createEm()
      const balance = buildBalance('15.2500', '0')
      mockLookups(balance)

      await expect(runCycleCount(em, 12, '15.25')).resolves.toMatchObject({ adjustmentDelta: '-3.25' })

      expect(balance.quantityOnHand).toBe('12')
      expect(persistedMovements(em)).toHaveLength(1)
    })

    it('compares the reviewed quantity at the precision stored by the balance', async () => {
      const em = createEm()
      const balance = buildBalance('999999999999.9992', '0')
      mockLookups(balance)

      await expect(runCycleCount(em, 2, '999999999999.9991')).rejects.toMatchObject({
        status: 409,
        body: { error: 'stale_balance', currentOnHand: '999999999999.9992' },
      })
      expect(balance.quantityOnHand).toBe('999999999999.9992')
      expect(em.flush).not.toHaveBeenCalled()
    })

    it.each([
      { counted: 9, label: 'count 9 against 10 reserved' },
      { counted: 8, label: 'count 8 against 10 reserved' },
      { counted: 0, label: 'count 0 against 10 reserved' },
    ])('rejects $label and leaves the balance, ledger and reservations untouched', async ({ counted }) => {
      const em = createEm()
      const balance = buildBalance('102', '10')
      mockLookups(balance)

      await expect(runCycleCount(em, counted)).rejects.toMatchObject({
        status: 409,
        body: { error: 'insufficient_stock', countedQuantity: String(counted), committedQuantity: '10' },
      } satisfies Partial<CrudHttpError>)

      expect(balance.quantityOnHand).toBe('102')
      expect(balance.quantityReserved).toBe('10')
      expect(availableOf(balance)).toBe(92)
      expect(persistedMovements(em)).toHaveLength(0)
      expect(em.flush).not.toHaveBeenCalled()
      expect(em.transactional).toHaveBeenCalledTimes(1)
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    })

    it('counts allocated stock as committed, not only reserved stock', async () => {
      const em = createEm()
      const balance = buildBalance('102', '6', '4')
      mockLookups(balance)

      await expect(runCycleCount(em, 9)).rejects.toMatchObject({
        status: 409,
        body: { error: 'insufficient_stock', committedQuantity: '10' },
      } satisfies Partial<CrudHttpError>)
      expect(balance.quantityOnHand).toBe('102')
      expect(persistedMovements(em)).toHaveLength(0)
    })

    it.each([
      { reserved: '10', allocated: '0' },
      { reserved: '6', allocated: '4' },
      { reserved: '0', allocated: '10' },
    ])('accepts a count exactly equal to committed stock (reserved $reserved, allocated $allocated)', async ({ reserved, allocated }) => {
      const em = createEm()
      const balance = buildBalance('102', reserved, allocated)
      mockLookups(balance)

      const result = await runCycleCount(em, 10)

      expect(result.adjustmentDelta).toBe('-92')
      expect(result.movementId).toBeTruthy()
      expect(balance.quantityOnHand).toBe('10')
      expect(balance.quantityReserved).toBe(reserved)
      expect(balance.quantityAllocated).toBe(allocated)
      expect(availableOf(balance)).toBe(0)
      const movements = persistedMovements(em)
      expect(movements).toHaveLength(1)
      expect(movements[0][1]).toMatchObject({ type: 'cycle_count', quantity: '-92' })
      expect(em.flush).toHaveBeenCalled()
      expect(emitWmsEvent).toHaveBeenCalledWith(
        'wms.inventory.reconciled',
        expect.objectContaining({ adjustmentDelta: '-92' }),
        { tenantId: TENANT, organizationId: ORG },
      )
    })

    it('accepts a normal shrinkage count that stays above committed stock', async () => {
      const em = createEm()
      const balance = buildBalance('102', '10')
      mockLookups(balance)

      const result = await runCycleCount(em, 95)

      expect(result.adjustmentDelta).toBe('-7')
      expect(balance.quantityOnHand).toBe('95')
      expect(availableOf(balance)).toBe(85)
      expect(persistedMovements(em)).toHaveLength(1)
    })

    it('accepts shrinkage down to zero when nothing is reserved or allocated', async () => {
      const em = createEm()
      const balance = buildBalance('102', '0')
      mockLookups(balance)

      const result = await runCycleCount(em, 0)

      expect(result.adjustmentDelta).toBe('-102')
      expect(balance.quantityOnHand).toBe('0')
      expect(persistedMovements(em)).toHaveLength(1)
    })

    it('accepts an overage count on a balance with reservations', async () => {
      const em = createEm()
      const balance = buildBalance('102', '10')
      mockLookups(balance)

      const result = await runCycleCount(em, 110)

      expect(result.adjustmentDelta).toBe('8')
      expect(balance.quantityOnHand).toBe('110')
      expect(availableOf(balance)).toBe(100)
    })

    it('rejects a count increasing stock after its catalog variant was deleted', async () => {
      const em = createEm()
      const balance = buildBalance('5', '0')
      mockLookups(balance)
      em.execute.mockResolvedValue([])

      await expect(runCycleCount(em, 7)).rejects.toMatchObject({ status: 422 })

      expect(balance.quantityOnHand).toBe('5')
      expect(persistedMovements(em)).toHaveLength(0)
    })

    it('allows legacy stock reductions after its catalog variant was deleted', async () => {
      const em = createEm()
      const balance = buildBalance('5', '0')
      mockLookups(balance)
      em.execute.mockResolvedValue([])

      await expect(runCycleCount(em, 3)).resolves.toMatchObject({ adjustmentDelta: '-2' })

      expect(balance.quantityOnHand).toBe('3')
    })

    it('still lets a count raise on-hand on an already overcommitted balance', async () => {
      const em = createEm()
      const balance = buildBalance('5', '10')
      mockLookups(balance)

      const result = await runCycleCount(em, 7)

      expect(result.adjustmentDelta).toBe('2')
      expect(balance.quantityOnHand).toBe('7')
    })

    it('persists a zero-delta receipt for a count matching on-hand instead of touching the balance', async () => {
      const em = createEm()
      const balance = buildBalance('102', '10')
      mockLookups(balance)

      const result = await runCycleCount(em, 102)

      expect(result.adjustmentDelta).toBe('0')
      expect(result.movementId).toBeTruthy()
      expect(balance.quantityOnHand).toBe('102')
      const movements = persistedMovements(em)
      expect(movements).toHaveLength(1)
      expect(movements[0][1]).toMatchObject({ type: 'cycle_count', quantity: '0' })
      expect(emitWmsEvent).toHaveBeenCalledWith(
        'wms.inventory.reconciled',
        expect.objectContaining({ adjustmentDelta: '0' }),
        { tenantId: TENANT, organizationId: ORG },
      )
    })

    it('applies the same availability bound as an ordinary negative adjustment', async () => {
      const handler = commandRegistry.get('wms.inventory.adjust')
      const adjust = async (delta: number) => {
        const em = createEm()
        const balance = buildBalance('102', '10')
        mockLookups(balance)
        const outcome = await handler!.execute!(
          {
            organizationId: ORG,
            tenantId: TENANT,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            delta,
            reason: 'damage',
            referenceId: REFERENCE_ID,
            performedBy: USER_ID,
          },
          createCtx(em),
        ).then(() => 'ok', (error: CrudHttpError) => error.body?.error)
        return { outcome, balance }
      }

      const overcommitted = await adjust(-93)
      expect(overcommitted.outcome).toBe('insufficient_stock')
      expect(overcommitted.balance.quantityOnHand).toBe('102')

      const exact = await adjust(-92)
      expect(exact.outcome).toBe('ok')
      expect(exact.balance.quantityOnHand).toBe('10')
    })
  })

  describe('replays by request instead of by computed delta', () => {
    const STORED_MOVEMENT_ID = 'movement-stored'
    const keyFor = (countedQuantity: number) =>
      buildCycleCountIdempotencyKey({
        referenceId: REFERENCE_ID,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_ID,
        catalogVariantId: VARIANT_ID,
        countedQuantity,
      })

    function setup(onHand: string, storedCountedQuantity: number) {
      const em = createEm()
      const balance = {
        id: 'balance-1',
        tenantId: TENANT,
        organizationId: ORG,
        warehouse: { id: WAREHOUSE_ID },
        location: { id: LOCATION_ID },
        catalogVariantId: VARIANT_ID,
        lot: null,
        serialNumber: null,
        quantityOnHand: onHand,
        quantityReserved: '0',
        quantityAllocated: '0',
      }
      findWithDecryption.mockImplementation(async (_em, entity) => entity === InventoryBalance && balance ? [balance] : [])
      findOneWithDecryption.mockImplementation((_em, entity, where: Record<string, unknown>) => {
        if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
        if (entity === WarehouseLocation) {
          return { id: LOCATION_ID, tenantId: TENANT, organizationId: ORG, warehouse: { id: WAREHOUSE_ID }, isActive: true }
        }
        if (entity === InventoryMovement && where?.idempotencyKey === keyFor(storedCountedQuantity)) {
          return { id: STORED_MOVEMENT_ID, type: 'cycle_count', quantity: '-2.0000' }
        }
        return null
      })
      const run = (countedQuantity: number, autoAdjust = true, expectedOnHand?: string) =>
        commandRegistry.get('wms.inventory.cycleCount')!.execute!(
          {
            organizationId: ORG,
            tenantId: TENANT,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            countedQuantity,
            expectedOnHand,
            autoAdjust,
            reason: 'count',
            referenceId: REFERENCE_ID,
            performedBy: USER_ID,
          },
          createCtx(em),
        ) as Promise<{ adjustmentDelta: string; movementId: string | null }>
      const movements = () => em.create.mock.calls.filter(([entity]) => entity === InventoryMovement)
      return { balance, run, movements }
    }

    it.each([
      { label: 'after another movement changed on-hand', onHand: '7', autoAdjust: true },
      { label: 'right after it posted, when the delta is now zero', onHand: '10', autoAdjust: true },
      { label: 'with autoAdjust off', onHand: '13', autoAdjust: false },
    ])('replays the stored movement for a count retried $label', async ({ onHand, autoAdjust }) => {
      const { balance, run, movements } = setup(onHand, 10)

      await expect(run(10, autoAdjust)).resolves.toEqual({ adjustmentDelta: '-2', movementId: STORED_MOVEMENT_ID })
      expect(balance.quantityOnHand).toBe(onHand)
      expect(movements()).toHaveLength(0)
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    })

    it('posts a different count under the same reference even when its delta matches an earlier one', async () => {
      const { balance, run, movements } = setup('13', 8)

      const result = await run(11)

      expect(result.adjustmentDelta).toBe('-2')
      expect(result.movementId).not.toBe(STORED_MOVEMENT_ID)
      expect(balance.quantityOnHand).toBe('11')
      expect(movements()).toHaveLength(1)
      expect(movements()[0][1]).toMatchObject({ type: 'cycle_count', quantity: '-2', idempotencyKey: keyFor(11) })
    })

    it('replays a stored count with expectedOnHand after stock moved instead of throwing stale_balance', async () => {
      const { balance, run, movements } = setup('15', 10)

      await expect(run(10, true, '12')).resolves.toEqual({ adjustmentDelta: '-2', movementId: STORED_MOVEMENT_ID })
      expect(balance.quantityOnHand).toBe('15')
      expect(movements()).toHaveLength(0)
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    })
  })

  describe('fences a pre-rollout movement|… receipt across the idempotency-key change', () => {
    const LEGACY_MOVEMENT_ID = 'movement-legacy'

    function setupLegacy(onHand: string) {
      const em = createEm()
      const balance = {
        id: 'balance-1',
        tenantId: TENANT,
        organizationId: ORG,
        warehouse: { id: WAREHOUSE_ID },
        location: { id: LOCATION_ID },
        catalogVariantId: VARIANT_ID,
        lot: null,
        serialNumber: null,
        quantityOnHand: onHand,
        quantityReserved: '0',
        quantityAllocated: '0',
      }
      findWithDecryption.mockImplementation(async (_em, entity) => entity === InventoryBalance && balance ? [balance] : [])
      findOneWithDecryption.mockImplementation((_em, entity, where: Record<string, unknown> | undefined) => {
        if (entity === Warehouse) return { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG }
        if (entity === WarehouseLocation) {
          return { id: LOCATION_ID, tenantId: TENANT, organizationId: ORG, warehouse: { id: WAREHOUSE_ID }, isActive: true }
        }
        const key = where?.idempotencyKey as { $like?: string } | string | undefined
        if (
          entity === InventoryMovement &&
          where?.organizationId === ORG &&
          where?.tenantId === TENANT &&
          where?.referenceId === REFERENCE_ID &&
          where?.warehouse === WAREHOUSE_ID &&
          where?.locationTo === LOCATION_ID &&
          where?.catalogVariantId === VARIANT_ID &&
          where?.type === 'cycle_count' &&
          Array.isArray(where?.$or) && where.$or.some((condition) => condition.serialNumber === null) &&
          typeof key === 'object' &&
          key?.$like === 'movement|%'
        ) {
          return { id: LEGACY_MOVEMENT_ID, type: 'cycle_count', quantity: '-2.0000' }
        }
        return null
      })
      const run = (countedQuantity: number, expectedOnHand?: string) =>
        commandRegistry.get('wms.inventory.cycleCount')!.execute!(
          {
            organizationId: ORG,
            tenantId: TENANT,
            warehouseId: WAREHOUSE_ID,
            locationId: LOCATION_ID,
            catalogVariantId: VARIANT_ID,
            countedQuantity,
            expectedOnHand,
            autoAdjust: true,
            reason: 'count',
            referenceId: REFERENCE_ID,
            performedBy: USER_ID,
          },
          createCtx(em),
        ) as Promise<{ adjustmentDelta: string; movementId: string | null }>
      const movements = () => em.create.mock.calls.filter(([entity]) => entity === InventoryMovement)
      return { balance, run, movements }
    }

    it('replays a count accepted before the rollout instead of applying a second adjustment after stock moved', async () => {
      const { balance, run, movements } = setupLegacy('7')

      await expect(run(10)).resolves.toEqual({ adjustmentDelta: '-2', movementId: LEGACY_MOVEMENT_ID })
      expect(balance.quantityOnHand).toBe('7')
      expect(movements()).toHaveLength(0)
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(emitCrudSideEffects).not.toHaveBeenCalled()
    })

    it('replays a pre-rollout count even when expectedOnHand is stale after stock moved', async () => {
      const { balance, run, movements } = setupLegacy('7')

      await expect(run(10, '12')).resolves.toEqual({ adjustmentDelta: '-2', movementId: LEGACY_MOVEMENT_ID })
      expect(balance.quantityOnHand).toBe('7')
      expect(movements()).toHaveLength(0)
    })
  })
})
