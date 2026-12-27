/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { PutawayTask, WarehouseLocation } from '../../data/entities'
import { emitWmsEvent } from '../../events'
import { buildPutawayCompleteReferenceId } from '../../lib/putaway'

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

const findPutawayCompleteMovementByReference = jest.fn()
const applyInventoryMoveInTransaction = jest.fn()
const emitInventoryMoveSideEffects = jest.fn(async () => undefined)

jest.mock('../inventory-actions', () => ({
  findPutawayCompleteMovementByReference: (...args: unknown[]) =>
    findPutawayCompleteMovementByReference(...args),
  applyInventoryMoveInTransaction: (...args: unknown[]) => applyInventoryMoveInTransaction(...args),
  emitInventoryMoveSideEffects: (...args: unknown[]) => emitInventoryMoveSideEffects(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = '99999999-9999-4999-8999-999999999999'
const TARGET_LOC = '88888888-8888-4888-8888-888888888888'
const MOVEMENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => ({
      id: 'generated-id',
      ...payload,
    })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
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

function createCtx(em: ReturnType<typeof createEm>, features: string[] = ['wms.manage_putaway', 'wms.adjust_inventory']) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') {
          return {
            userHasAllFeatures: async (_userId: string, required: string[]) =>
              required.every((feature) => features.includes(feature) || features.includes('wms.*')),
          }
        }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG, features },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function openTask(overrides: Record<string, unknown> = {}) {
  return {
    id: TASK_ID,
    tenantId: TENANT,
    organizationId: ORG,
    warehouse: { id: '55555555-5555-4555-8555-555555555555' },
    sourceLocationId: '66666666-6666-4666-8666-666666666666',
    targetLocationId: null,
    catalogVariantId: '77777777-7777-4777-8777-777777777777',
    lotId: null,
    quantity: '5',
    status: 'open',
    assignedTo: USER_ID,
    priority: 5,
    putawayKey: 'wms:asn:attempt-1',
    metadata: null,
    createdAt: new Date('2026-08-01T00:00:00.000Z'),
    updatedAt: new Date('2026-08-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

describe('wms.putaway-tasks.complete event emit', () => {
  beforeAll(async () => {
    await import('../putaway')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    findPutawayCompleteMovementByReference.mockReset()
    applyInventoryMoveInTransaction.mockReset()
    emitInventoryMoveSideEffects.mockClear()
    ;(emitWmsEvent as jest.Mock).mockClear()
  })

  it('does not emit wms.putaway.completed on move-succeeded status-finish retry', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const task = openTask({ status: 'in_progress' })
    const existingMovement = {
      id: MOVEMENT_ID,
      quantity: '5',
      catalogVariantId: task.catalogVariantId,
    }

    findOneWithDecryption.mockImplementation(async (_em, entity, _where, options) => {
      if (entity === PutawayTask) {
        expect(options).toEqual({ lockMode: LockMode.PESSIMISTIC_WRITE })
        return task
      }
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(existingMovement)

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    const result = await handler!.execute(
      {
        organizationId: ORG,
        tenantId: TENANT,
        id: TASK_ID,
        targetLocationId: TARGET_LOC,
        confirmedQuantity: 5,
        performedBy: USER_ID,
      },
      ctx as never,
    )

    expect(result).toEqual({ taskId: TASK_ID, movementId: MOVEMENT_ID })
    expect(task.status).toBe('done')
    expect(applyInventoryMoveInTransaction).not.toHaveBeenCalled()
    expect(emitWmsEvent).not.toHaveBeenCalledWith(
      'wms.putaway.completed',
      expect.anything(),
    )
    expect(buildPutawayCompleteReferenceId(TASK_ID)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
  })

  it('completes one serial task and retries without a second move', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const task = openTask({ quantity: '1', serialNumber: 'S1', status: 'open' })
    const sibling = openTask({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      quantity: '1',
      serialNumber: 'S2',
      status: 'open',
    })

    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === PutawayTask) return task
      if (entity === Warehouse) return { id: task.warehouse.id, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        const id = String((where as { id?: string }).id)
        return {
          id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: '55555555-5555-4555-8555-555555555555' },
          isActive: true,
          type: id === task.sourceLocationId ? 'staging' : 'bin',
        }
      }
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)
    applyInventoryMoveInTransaction.mockResolvedValue({
      movementId: MOVEMENT_ID,
      warehouseId: '55555555-5555-4555-8555-555555555555',
      catalogVariantId: task.catalogVariantId,
      quantity: 1,
      tenantId: TENANT,
      organizationId: ORG,
      movementEntity: { id: MOVEMENT_ID, quantity: '1' },
      balances: [],
      idempotentReplay: false,
    })

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    const input = {
      organizationId: ORG,
      tenantId: TENANT,
      id: TASK_ID,
      targetLocationId: TARGET_LOC,
      confirmedQuantity: 1,
      performedBy: USER_ID,
    }
    const result = await handler!.execute(input, ctx as never)

    expect(result).toEqual({ taskId: TASK_ID, movementId: MOVEMENT_ID })
    expect(applyInventoryMoveInTransaction).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({ serialNumber: 'S1', quantity: 1 }),
      { trx: em, warehouse: expect.objectContaining({ id: task.warehouse.id }) },
    )
    expect(task.status).toBe('done')
    expect(sibling.status).toBe('open')

    findPutawayCompleteMovementByReference.mockResolvedValue({
      id: MOVEMENT_ID,
      quantity: '1',
      catalogVariantId: task.catalogVariantId,
    })
    await handler!.execute(input, ctx as never)
    expect(applyInventoryMoveInTransaction).toHaveBeenCalledTimes(1)
  })

  it('refuses operator complete when task is not assigned to them', async () => {
    const em = createEm()
    const ctx = createCtx(em, ['wms.adjust_inventory'])
    const task = openTask({
      assignedTo: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      status: 'open',
    })

<<<<<<< HEAD
    findOneWithDecryption.mockImplementation(async (_em, entity) => {
      if (entity === PutawayTask) return task
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)
=======
      findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
        if (entity === PutawayTask) return task
        if (entity === Warehouse) return { id: task.warehouse.id, tenantId: TENANT, organizationId: ORG }
        if (entity === WarehouseLocation) {
          const id = String((where as { id?: string }).id)
          return {
            id,
            tenantId: TENANT,
            organizationId: ORG,
            warehouse: { id: '55555555-5555-4555-8555-555555555555' },
            isActive: true,
            type: id === task.sourceLocationId ? 'staging' : 'bin',
          }
        }
        return null
      })
      findPutawayCompleteMovementByReference.mockResolvedValue(null)
      applyInventoryMoveInTransaction.mockResolvedValue({
        movementId: MOVEMENT_ID,
        warehouseId: '55555555-5555-4555-8555-555555555555',
        catalogVariantId: task.catalogVariantId,
        quantity: 5,
        tenantId: TENANT,
        organizationId: ORG,
        movementEntity: { id: MOVEMENT_ID, quantity: '5' },
        balances: [],
        idempotentReplay: false,
      })
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    await expect(
      handler!.execute(
        {
          organizationId: ORG,
          tenantId: TENANT,
          id: TASK_ID,
          targetLocationId: TARGET_LOC,
          confirmedQuantity: 5,
          performedBy: USER_ID,
        },
        ctx as never,
<<<<<<< HEAD
      ),
    ).rejects.toMatchObject({ status: 403 })
=======
      )
      expect(result).toEqual({ taskId: TASK_ID, movementId: MOVEMENT_ID })
      expect(task.status).toBe('done')
    }
  })

  it('allows wms.adjust_inventory-only operator to complete their own assigned task', async () => {
    const em = createEm()
    const ctx = createCtx(em, ['wms.adjust_inventory'])
    const task = openTask({ assignedTo: USER_ID, status: 'in_progress', quantity: '5' })

    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === PutawayTask) return task
      if (entity === Warehouse) return { id: task.warehouse.id, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        const id = String((where as { id?: string }).id)
        return {
          id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: '55555555-5555-4555-8555-555555555555' },
          isActive: true,
          type: id === task.sourceLocationId ? 'staging' : 'bin',
        }
      }
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)
    applyInventoryMoveInTransaction.mockResolvedValue({
      movementId: MOVEMENT_ID,
      warehouseId: '55555555-5555-4555-8555-555555555555',
      catalogVariantId: task.catalogVariantId,
      quantity: 5,
      tenantId: TENANT,
      organizationId: ORG,
      movementEntity: { id: MOVEMENT_ID, quantity: '5' },
      balances: [],
      idempotentReplay: false,
    })

    const handler = commandRegistry.get('wms.putaway-tasks.complete')!
    const result = await handler.execute(
      {
        organizationId: ORG,
        tenantId: TENANT,
        id: TASK_ID,
        targetLocationId: TARGET_LOC,
        confirmedQuantity: 5,
        performedBy: USER_ID,
      },
      ctx as never,
    )
    expect(result).toEqual({ taskId: TASK_ID, movementId: MOVEMENT_ID })
    expect(task.status).toBe('done')
  })

  it.each([null, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])(
    'refuses operator complete when task assignedTo=%s',
    async (assignedTo) => {
      const em = createEm()
      const ctx = createCtx(em, ['wms.adjust_inventory'])
      const task = openTask({
        assignedTo,
        status: 'open',
      })

      findOneWithDecryption.mockImplementation(async (_em, entity) => {
        if (entity === PutawayTask) return task
        return null
      })
      findPutawayCompleteMovementByReference.mockResolvedValue(null)

      const handler = commandRegistry.get('wms.putaway-tasks.complete')
      await expect(
        handler!.execute(
          {
            organizationId: ORG,
            tenantId: TENANT,
            id: TASK_ID,
            targetLocationId: TARGET_LOC,
            confirmedQuantity: 5,
            performedBy: USER_ID,
          },
          ctx as never,
        ),
      ).rejects.toMatchObject({ status: 403 })
    },
  )

  it('rejects a conflicting lot before moving stock or rewriting the task lot', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const taskLot = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const otherLot = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const task = openTask({ lotId: taskLot, status: 'open', quantity: '4' })

    findOneWithDecryption.mockImplementation(async (_em, entity) => {
      if (entity === PutawayTask) return task
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    await expect(
      handler!.execute(
        {
          organizationId: ORG,
          tenantId: TENANT,
          id: TASK_ID,
          targetLocationId: TARGET_LOC,
          confirmedQuantity: 4,
          lotId: otherLot,
          performedBy: USER_ID,
        },
        ctx as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'putaway_lot_mismatch' } })

    expect(task.lotId).toBe(taskLot)
    expect(task.status).toBe('open')
    expect(applyInventoryMoveInTransaction).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects putaway that exceeds the destination capacity before moving stock', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const task = openTask({ quantity: '10', status: 'open', sourceLocationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })
    em.execute.mockResolvedValue([{ total: '0' }])

    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === PutawayTask) return task
      if (entity === Warehouse) return { id: task.warehouse.id, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        const id = String((where as { id?: string }).id)
        return {
          id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: '55555555-5555-4555-8555-555555555555' },
          isActive: true,
          type: id === task.sourceLocationId ? 'staging' : 'bin',
          capacityUnits: id === TARGET_LOC ? '5' : null,
        }
      }
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    await expect(
      handler!.execute(
        {
          organizationId: ORG,
          tenantId: TENANT,
          id: TASK_ID,
          targetLocationId: TARGET_LOC,
          confirmedQuantity: 10,
          performedBy: USER_ID,
        },
        ctx as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'location_capacity_exceeded' } })

    expect(task.status).toBe('open')
    expect(applyInventoryMoveInTransaction).not.toHaveBeenCalled()
    const capacitySql = String(em.execute.mock.calls[0]?.[0]).toLowerCase()
    expect(capacitySql).toContain('sum(quantity_on_hand)')
    expect(capacitySql).not.toContain('for update')
    expect(em.execute.mock.calls[0]?.[1]).toEqual([
      ORG,
      TENANT,
      TARGET_LOC,
    ])
    const stockLocks = findOneWithDecryption.mock.calls
      .filter(([, entity, , options]) =>
        (entity === Warehouse || entity === WarehouseLocation) && options?.lockMode !== undefined,
      )
      .map(([, entity, where, options]) => [entity, where.id, options])
    expect(stockLocks).toEqual([
      [Warehouse, task.warehouse.id, { lockMode: LockMode.PESSIMISTIC_READ }],
      [WarehouseLocation, TARGET_LOC, { lockMode: LockMode.PESSIMISTIC_WRITE }],
      [WarehouseLocation, task.sourceLocationId, { lockMode: LockMode.PESSIMISTIC_WRITE }],
    ])
  })

  it('completes putaway that fits the remaining destination capacity', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const task = openTask({ quantity: '2', status: 'open' })
    em.execute.mockResolvedValue([{ total: '8' }])

    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === PutawayTask) return task
      if (entity === Warehouse) return { id: task.warehouse.id, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        const id = String((where as { id?: string }).id)
        return {
          id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: '55555555-5555-4555-8555-555555555555' },
          isActive: true,
          type: id === task.sourceLocationId ? 'staging' : 'bin',
          capacityUnits: id === TARGET_LOC ? '10' : null,
        }
      }
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)
    applyInventoryMoveInTransaction.mockResolvedValue({
      movementId: MOVEMENT_ID,
      warehouseId: '55555555-5555-4555-8555-555555555555',
      catalogVariantId: task.catalogVariantId,
      quantity: 2,
      tenantId: TENANT,
      organizationId: ORG,
      movementEntity: { id: MOVEMENT_ID },
      balances: [],
      idempotentReplay: false,
    })

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    await handler!.execute(
      {
        organizationId: ORG,
        tenantId: TENANT,
        id: TASK_ID,
        targetLocationId: TARGET_LOC,
        confirmedQuantity: 2,
        performedBy: USER_ID,
      },
      ctx as never,
    )

    expect(applyInventoryMoveInTransaction).toHaveBeenCalledTimes(1)
    expect(task.status).toBe('done')
  })

  it('rejects putaway when occupied capacity cannot fit the incoming quantity', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const task = openTask({ quantity: '3', status: 'open' })
    em.execute.mockResolvedValue([{ total: '8' }])

    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === PutawayTask) return task
      if (entity === Warehouse) return { id: task.warehouse.id, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        const id = String((where as { id?: string }).id)
        return {
          id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: '55555555-5555-4555-8555-555555555555' },
          isActive: true,
          type: id === task.sourceLocationId ? 'staging' : 'bin',
          capacityUnits: id === TARGET_LOC ? '10' : null,
        }
      }
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    await expect(
      handler!.execute(
        {
          organizationId: ORG,
          tenantId: TENANT,
          id: TASK_ID,
          targetLocationId: TARGET_LOC,
          confirmedQuantity: 3,
          performedBy: USER_ID,
        },
        ctx as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'location_capacity_exceeded' } })

    expect(applyInventoryMoveInTransaction).not.toHaveBeenCalled()
    expect(task.status).toBe('open')
  })

  it('rejects fractional completion of a serial task before moving stock', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const task = openTask({ quantity: '1', serialNumber: 'SN-1', status: 'open' })

    findOneWithDecryption.mockImplementation(async (_em, entity) => {
      if (entity === PutawayTask) return task
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    await expect(
      handler!.execute(
        {
          organizationId: ORG,
          tenantId: TENANT,
          id: TASK_ID,
          targetLocationId: TARGET_LOC,
          confirmedQuantity: 0.5,
          performedBy: USER_ID,
        },
        ctx as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'invalid_putaway_quantity' } })

    expect(task.status).toBe('open')
    expect(task.quantity).toBe('1')
    expect(applyInventoryMoveInTransaction).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
  })

  it.each(['wms.adjust_inventory', 'wms.manage_putaway'])('creates just the residual for a partial completion with %s', async (feature) => {
    const em = createEm()
    const ctx = createCtx(em, [feature])
    const task = openTask({ quantity: '5', serialNumber: null, status: 'open' })

    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === PutawayTask) {
        if ((where as { putawayKey?: string }).putawayKey) return null
        return task
      }
      if (entity === Warehouse) return { id: task.warehouse.id, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        const id = String((where as { id?: string }).id)
        return {
          id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: '55555555-5555-4555-8555-555555555555' },
          isActive: true,
          type: id === task.sourceLocationId ? 'staging' : 'bin',
        }
      }
      return null
    })
    findWithDecryption.mockResolvedValue([])
    findPutawayCompleteMovementByReference.mockResolvedValue(null)
    applyInventoryMoveInTransaction.mockResolvedValue({
      movementId: MOVEMENT_ID,
      warehouseId: '55555555-5555-4555-8555-555555555555',
      catalogVariantId: task.catalogVariantId,
      quantity: 4,
      tenantId: TENANT,
      organizationId: ORG,
      movementEntity: { id: MOVEMENT_ID, quantity: '4' },
      balances: [],
      idempotentReplay: false,
    })

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    await handler!.execute(
      {
        organizationId: ORG,
        tenantId: TENANT,
        id: TASK_ID,
        targetLocationId: TARGET_LOC,
        confirmedQuantity: 4,
        performedBy: USER_ID,
      },
      ctx as never,
    )

    expect(applyInventoryMoveInTransaction).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({ quantity: 4, serialNumber: undefined }),
      { trx: em, warehouse: expect.objectContaining({ id: task.warehouse.id }) },
    )
    expect(task.status).toBe('done')
    expect(task.quantity).toBe('4')
    expect(em.create).toHaveBeenCalledTimes(1)
    expect(em.create).toHaveBeenCalledWith(PutawayTask, expect.objectContaining({
      tenantId: TENANT,
      organizationId: ORG,
      warehouse: { id: task.warehouse.id },
      sourceLocationId: task.sourceLocationId,
      targetLocationId: null,
      catalogVariantId: task.catalogVariantId,
      lotId: task.lotId,
      serialNumber: null,
      quantity: '1',
      status: 'open',
      assignedTo: USER_ID,
      putawayKey: `wms:putaway-residual:${TASK_ID}`,
    }))
    expect(emitWmsEvent).toHaveBeenCalledWith(
      'wms.putaway.created',
      expect.objectContaining({ id: 'generated-id', sourceLocationId: task.sourceLocationId, quantity: '1' }),
      expect.anything(),
    )
    expect(emitWmsEvent).toHaveBeenCalledWith(
      'wms.putaway.completed',
      expect.objectContaining({ id: task.id, movementId: MOVEMENT_ID, quantity: '4' }),
      expect.anything(),
    )
  })

  it('requires management permission for independent task creation', async () => {
    const em = createEm()
    const task = openTask()
    const handler = commandRegistry.get('wms.putaway-tasks.create')!
    await expect(handler.execute({
      organizationId: ORG,
      tenantId: TENANT,
      warehouseId: task.warehouse.id,
      sourceLocationId: task.sourceLocationId,
      catalogVariantId: task.catalogVariantId,
      quantity: 1,
      assignedTo: USER_ID,
    }, createCtx(em, ['wms.adjust_inventory']) as never)).rejects.toMatchObject({ status: 403 })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('completes with the task lot when the client omits lotId', async () => {
    const em = createEm()
    const ctx = createCtx(em)
    const taskLot = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const task = openTask({ lotId: taskLot, status: 'open', quantity: '4' })

    findOneWithDecryption.mockImplementation(async (_em, entity, where) => {
      if (entity === PutawayTask) return task
      if (entity === Warehouse) return { id: task.warehouse.id, tenantId: TENANT, organizationId: ORG }
      if (entity === WarehouseLocation) {
        const id = String((where as { id?: string }).id)
        return {
          id,
          tenantId: TENANT,
          organizationId: ORG,
          warehouse: { id: '55555555-5555-4555-8555-555555555555' },
          isActive: true,
          type: id === task.sourceLocationId ? 'staging' : 'bin',
        }
      }
      return null
    })
    findPutawayCompleteMovementByReference.mockResolvedValue(null)
    applyInventoryMoveInTransaction.mockResolvedValue({
      movementId: MOVEMENT_ID,
      warehouseId: '55555555-5555-4555-8555-555555555555',
      catalogVariantId: task.catalogVariantId,
      quantity: 4,
      tenantId: TENANT,
      organizationId: ORG,
      movementEntity: { id: MOVEMENT_ID, quantity: '4' },
      balances: [],
      idempotentReplay: false,
    })

    const handler = commandRegistry.get('wms.putaway-tasks.complete')
    await handler!.execute(
      {
        organizationId: ORG,
        tenantId: TENANT,
        id: TASK_ID,
        targetLocationId: TARGET_LOC,
        confirmedQuantity: 4,
        performedBy: USER_ID,
      },
      ctx as never,
    )

    expect(applyInventoryMoveInTransaction).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({ lotId: taskLot, quantity: 4 }),
      { trx: em, warehouse: expect.objectContaining({ id: task.warehouse.id }) },
    )
    expect(task.lotId).toBe(taskLot)
    expect(task.status).toBe('done')
>>>>>>> 839a6eb8a5 (fix(wms): preserve stock counts, serial identity and sales order reservations (#14378) (#14380))
  })
})
