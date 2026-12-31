/** @jest-environment node */

import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  InventoryBalance,
  InventoryMovement,
  ProductInventoryProfile,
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

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    emInstance: { findOne: (...args: unknown[]) => unknown },
    entity: unknown,
    filters: unknown,
    options?: unknown,
  ) => emInstance.findOne(entity, filters, options),
  findWithDecryption: (
    emInstance: { find: (...args: unknown[]) => unknown },
    entity: unknown,
    filters: unknown,
    options?: unknown,
  ) => emInstance.find(entity, filters, options),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '99999999-9999-4999-8999-999999999999'
const WH_LOW = '33333333-3333-4333-8333-333333333333'
const WH_HIGH = '44444444-4444-4444-8444-444444444444'
const WH_THIRD = '55555555-5555-4555-8555-555555555555'
const LOC_PARENT = '66666666-6666-4666-8666-666666666666'
const LOC_CHILD = '77777777-7777-4777-8777-777777777777'
const VARIANT_ID = '88888888-8888-4888-8888-888888888888'

type StoredWarehouse = {
  id: string
  organizationId: string
  tenantId: string
  code: string
  name: string
  deletedAt: Date | null
}

type StoredLocation = {
  id: string
  organizationId: string
  tenantId: string
  warehouse: StoredWarehouse
  parent: StoredLocation | null
  code: string
  type: string
  isActive: boolean
  capacityUnits: string | null
  capacityWeight: string | null
  constraints: Record<string, unknown> | null
  metadata: Record<string, unknown> | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
}

function makeWarehouse(id: string, code: string): StoredWarehouse {
  return { id, organizationId: ORG, tenantId: TENANT, code, name: code, deletedAt: null }
}

function makeLocation(overrides: Partial<StoredLocation> & { id: string; warehouse: StoredWarehouse; code: string }): StoredLocation {
  return {
    organizationId: ORG,
    tenantId: TENANT,
    parent: null,
    type: 'bin',
    isActive: true,
    capacityUnits: null,
    capacityWeight: null,
    constraints: null,
    metadata: null,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-16T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

type SimulatedLockMode = 'read' | 'write'

class KeyedLockManager {
  private readonly writeOwners = new Map<string, string>()
  private readonly readOwners = new Map<string, Set<string>>()
  private readonly waiters = new Map<string, Array<() => void>>()
  public readonly history: Array<{ tx: string; key: string; mode: SimulatedLockMode }> = []

  private isBlocked(tx: string, key: string, mode: SimulatedLockMode): boolean {
    const writer = this.writeOwners.get(key)
    if (writer && writer !== tx) return true
    if (mode === 'write') {
      const readers = this.readOwners.get(key)
      if (readers) {
        for (const reader of readers) {
          if (reader !== tx) return true
        }
      }
    }
    return false
  }

  async acquire(tx: string, key: string, mode: SimulatedLockMode = 'write'): Promise<void> {
    while (this.isBlocked(tx, key, mode)) {
      await new Promise<void>((resolve) => {
        const queue = this.waiters.get(key) ?? []
        queue.push(resolve)
        this.waiters.set(key, queue)
      })
    }
    if (mode === 'write') {
      this.writeOwners.set(key, tx)
    } else {
      const readers = this.readOwners.get(key) ?? new Set<string>()
      readers.add(tx)
      this.readOwners.set(key, readers)
    }
    this.history.push({ tx, key, mode })
  }

  releaseAll(tx: string): void {
    const touchedKeys = new Set<string>()
    for (const [key, owner] of Array.from(this.writeOwners.entries())) {
      if (owner !== tx) continue
      this.writeOwners.delete(key)
      touchedKeys.add(key)
    }
    for (const [key, readers] of Array.from(this.readOwners.entries())) {
      if (!readers.delete(tx)) continue
      if (readers.size === 0) this.readOwners.delete(key)
      touchedKeys.add(key)
    }
    for (const key of touchedKeys) {
      const queue = this.waiters.get(key)
      if (!queue || queue.length === 0) continue
      this.waiters.delete(key)
      for (const wake of queue) wake()
    }
  }
}

function createTransactionalWorld(initial: {
  warehouses: StoredWarehouse[]
  locations: StoredLocation[]
}) {
  const warehouses = new Map(initial.warehouses.map((w) => [w.id, w]))
  const locations = new Map(initial.locations.map((l) => [l.id, l]))
  const balances: Array<Record<string, unknown>> = []
  const movements: Array<Record<string, unknown>> = []
  const locks = new KeyedLockManager()
  let nextTxId = 0

  function createSession(hooks?: {
    onBeforeLock?: (key: string, tx: string) => Promise<void> | void
    onAfterLock?: (key: string, tx: string) => Promise<void> | void
  }) {
    const tx = `tx-${++nextTxId}`
    let inTx = false
    const pendingLocations: StoredLocation[] = []

    const em = {
      isInTransaction: () => inTx,
      begin: jest.fn(async () => {
        inTx = true
      }),
      commit: jest.fn(async () => {
        inTx = false
        locks.releaseAll(tx)
      }),
      rollback: jest.fn(async () => {
        pendingLocations.length = 0
        inTx = false
        locks.releaseAll(tx)
      }),
      transactional: jest.fn(async <T>(callback: (trx: typeof em) => Promise<T>): Promise<T> => {
        await em.begin()
        try {
          const result = await callback(em)
          await em.commit()
          return result
        } catch (err) {
          await em.rollback()
          throw err
        }
      }),
      getConnection: () => ({
        execute: jest.fn(async () => []),
      }),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        if (entity === WarehouseLocation) {
          return {
            id: (data.id as string | undefined) ?? LOC_CHILD,
            createdAt: new Date(),
            updatedAt: new Date(),
            deletedAt: null,
            ...data,
          }
        }
        return { id: `generated-${Math.random()}`, ...data }
      }),
      persist: jest.fn((entity: Record<string, unknown>) => {
        if ('code' in entity && 'warehouse' in entity) {
          pendingLocations.push(entity as unknown as StoredLocation)
        } else if ('quantityOnHand' in entity) {
          balances.push(entity)
        } else if ('movementType' in entity) {
          movements.push(entity)
        }
        return em
      }),
      flush: jest.fn(async () => {
        for (const loc of pendingLocations.splice(0)) {
          locations.set(loc.id, loc)
        }
      }),
      find: jest.fn(async () => []),
      findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>, options?: { lockMode?: LockMode }) => {
        const lockMode: SimulatedLockMode | null =
          options?.lockMode === LockMode.PESSIMISTIC_WRITE
            ? 'write'
            : options?.lockMode === LockMode.PESSIMISTIC_READ
              ? 'read'
              : null

        if (entity === Warehouse) {
          const id = filters.id as string
          if (lockMode) {
            const key = `warehouse:${id}`
            await hooks?.onBeforeLock?.(key, tx)
            await locks.acquire(tx, key, lockMode)
            await hooks?.onAfterLock?.(key, tx)
          }
          const wh = warehouses.get(id) ?? null
          if (!wh) return null
          if (filters.deletedAt === null && wh.deletedAt !== null) return null
          return wh
        }

        if (entity === WarehouseLocation) {
          if (typeof filters.id === 'string') {
            const id = filters.id
            if (lockMode) {
              const key = `location:${id}`
              await hooks?.onBeforeLock?.(key, tx)
              await locks.acquire(tx, key, lockMode)
              await hooks?.onAfterLock?.(key, tx)
            }
            const loc = locations.get(id) ?? null
            if (!loc) return null
            if (filters.deletedAt === null && loc.deletedAt !== null) return null
            return loc
          }
          if (typeof filters.parent === 'string') {
            for (const loc of locations.values()) {
              const parentId = loc.parent ? loc.parent.id : null
              if (parentId !== filters.parent) continue
              if (filters.deletedAt === null && loc.deletedAt !== null) continue
              return loc
            }
            return null
          }
          if (typeof filters.code === 'string' && typeof filters.warehouse === 'string') {
            for (const loc of locations.values()) {
              if (loc.code !== filters.code) continue
              if (loc.warehouse.id !== filters.warehouse) continue
              if (filters.deletedAt === null && loc.deletedAt !== null) continue
              return loc
            }
            return null
          }
          return null
        }

        if (entity === InventoryBalance || entity === InventoryMovement || entity === ProductInventoryProfile) {
          return null
        }

        return null
      }),
    }

    const ctx = {
      auth: { sub: USER, tenantId: TENANT, orgId: ORG },
      selectedOrganizationId: ORG,
      container: {
        resolve: (name: string) => {
          if (name === 'em') return { fork: () => em }
          if (name === 'dataEngine') {
            return {
              setCustomFields: jest.fn(async () => undefined),
              markOrmEntityChange: jest.fn(),
              flushOrmEntityChanges: jest.fn(async () => undefined),
            }
          }
          if (name === 'rbacService') return { userHasAllFeatures: async () => true }
          if (name === 'organizationHierarchyService') return { resolveAncestorIds: async () => [] }
          throw new Error(`unexpected resolve: ${name}`)
        },
      },
    }

    return { em, ctx, tx }
  }

  return { warehouses, locations, balances, movements, locks, createSession }
}

describe('WMS location integrity — locking, concurrency & archive guards (#11902, #11903, #11985, #11989)', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
    await import('../inventory-actions')
  })

  describe('reject archiving a location with live child locations (#11902)', () => {
    it('refuses wms.locations.delete with 409 location_has_children when a live child exists', async () => {
      const wh = makeWarehouse(WH_LOW, 'WH-A')
      const parent = makeLocation({ id: LOC_PARENT, warehouse: wh, code: 'RACK-01' })
      const child = makeLocation({ id: LOC_CHILD, warehouse: wh, code: 'BIN-01', parent })
      const world = createTransactionalWorld({ warehouses: [wh], locations: [parent, child] })
      const session = world.createSession()

      const err = await commandRegistry
        .get('wms.locations.delete')!
        .execute({ id: LOC_PARENT } as never, session.ctx as never)
        .catch((e: unknown) => e)

      expect(err).toBeInstanceOf(CrudHttpError)
      expect((err as CrudHttpError).status).toBe(409)
      expect((err as CrudHttpError).body).toMatchObject({ code: 'location_has_children' })
      expect(parent.deletedAt).toBeNull()
      expect(session.em.flush).not.toHaveBeenCalled()
      expect(session.em.rollback).toHaveBeenCalledTimes(1)
    })

    it('allows archiving a location once all child locations are archived', async () => {
      const wh = makeWarehouse(WH_LOW, 'WH-A')
      const parent = makeLocation({ id: LOC_PARENT, warehouse: wh, code: 'RACK-01' })
      const archivedChild = makeLocation({
        id: LOC_CHILD,
        warehouse: wh,
        code: 'BIN-01',
        parent,
        deletedAt: new Date('2026-05-01T00:00:00.000Z'),
      })
      const world = createTransactionalWorld({ warehouses: [wh], locations: [parent, archivedChild] })
      const session = world.createSession()

      await commandRegistry.get('wms.locations.delete')!.execute({ id: LOC_PARENT } as never, session.ctx as never)

      expect(parent.deletedAt).toBeInstanceOf(Date)
      expect(session.em.flush).toHaveBeenCalledTimes(1)
      expect(session.em.commit).toHaveBeenCalledTimes(1)
    })

    it('refuses wms.locations.create.undo with 409 location_has_children when a child was added', async () => {
      const wh = makeWarehouse(WH_LOW, 'WH-A')
      const parent = makeLocation({ id: LOC_PARENT, warehouse: wh, code: 'RACK-01' })
      const child = makeLocation({ id: LOC_CHILD, warehouse: wh, code: 'BIN-01', parent })
      const world = createTransactionalWorld({ warehouses: [wh], locations: [parent, child] })
      const session = world.createSession()

      const err = await commandRegistry
        .get('wms.locations.create')!
        .undo!({
          input: {},
          ctx: session.ctx as never,
          undoToken: 'undo-1',
          logEntry: {
            commandPayload: {
              undo: {
                after: {
                  id: LOC_PARENT,
                  organizationId: ORG,
                  tenantId: TENANT,
                  warehouseId: WH_LOW,
                  parentId: null,
                  code: 'RACK-01',
                  type: 'bin',
                  isActive: true,
                  capacityUnits: null,
                  capacityWeight: null,
                  constraints: null,
                  metadata: null,
                  createdAt: parent.createdAt.toISOString(),
                  updatedAt: parent.updatedAt.toISOString(),
                },
              },
            },
          } as never,
        })
        .catch((e: unknown) => e)

      expect(err).toBeInstanceOf(CrudHttpError)
      expect((err as CrudHttpError).status).toBe(409)
      expect((err as CrudHttpError).body).toMatchObject({ code: 'location_has_children' })
      expect(parent.deletedAt).toBeNull()
      expect(session.em.flush).not.toHaveBeenCalled()
    })
  })

  describe('stable warehouse-first lock order (#11989)', () => {
    it('locks warehouses in ascending ID order before locking the location regardless of move direction', async () => {
      const whLow = makeWarehouse(WH_LOW, 'WH-LOW')
      const whHigh = makeWarehouse(WH_HIGH, 'WH-HIGH')
      const loc = makeLocation({ id: LOC_PARENT, warehouse: whHigh, code: 'BIN-01' })
      const world = createTransactionalWorld({ warehouses: [whLow, whHigh], locations: [loc] })
      const session = world.createSession()

      // Moving from WH_HIGH -> WH_LOW must still lock WH_LOW first, then WH_HIGH, then LOC_PARENT.
      await commandRegistry
        .get('wms.locations.update')!
        .execute({ id: LOC_PARENT, warehouseId: WH_LOW } as never, session.ctx as never)

      expect(world.locks.history.map((entry) => entry.key)).toEqual([
        `warehouse:${WH_LOW}`,
        `warehouse:${WH_HIGH}`,
        `location:${LOC_PARENT}`,
      ])
    })

    it('returns 409 location_moved when a concurrent move relocates the location to an unlocked warehouse before delete locks it', async () => {
      const whLow = makeWarehouse(WH_LOW, 'WH-LOW')
      const whHigh = makeWarehouse(WH_HIGH, 'WH-HIGH')
      const loc = makeLocation({ id: LOC_PARENT, warehouse: whLow, code: 'BIN-01' })
      const world = createTransactionalWorld({ warehouses: [whLow, whHigh], locations: [loc] })

      // Simulate another transaction committing a move WH_LOW -> WH_HIGH just before delete locks WH_LOW.
      const session = world.createSession({
        onBeforeLock: (key) => {
          if (key === `warehouse:${WH_LOW}`) {
            loc.warehouse = whHigh
          }
        },
      })

      const err = await commandRegistry
        .get('wms.locations.delete')!
        .execute({ id: LOC_PARENT } as never, session.ctx as never)
        .catch((e: unknown) => e)

      expect(err).toBeInstanceOf(CrudHttpError)
      expect((err as CrudHttpError).status).toBe(409)
      expect((err as CrudHttpError).body).toMatchObject({ code: 'location_moved' })
      expect(loc.deletedAt).toBeNull()
    })

    it('returns 409 location_moved when a concurrent move relocates the location to a third unlocked warehouse before update locks it', async () => {
      const whLow = makeWarehouse(WH_LOW, 'WH-LOW')
      const whHigh = makeWarehouse(WH_HIGH, 'WH-HIGH')
      const whThird = makeWarehouse(WH_THIRD, 'WH-THIRD')
      const loc = makeLocation({ id: LOC_PARENT, warehouse: whLow, code: 'BIN-01' })
      const world = createTransactionalWorld({ warehouses: [whLow, whHigh, whThird], locations: [loc] })

      const session = world.createSession({
        onBeforeLock: (key) => {
          if (key === `warehouse:${WH_LOW}`) {
            loc.warehouse = whThird
          }
        },
      })

      const err = await commandRegistry
        .get('wms.locations.update')!
        .execute({ id: LOC_PARENT, warehouseId: WH_HIGH } as never, session.ctx as never)
        .catch((e: unknown) => e)

      expect(err).toBeInstanceOf(CrudHttpError)
      expect((err as CrudHttpError).status).toBe(409)
      expect((err as CrudHttpError).body).toMatchObject({ code: 'location_moved' })
    })

    it('serializes concurrent delete and move back into the same warehouse without lock-order inversion', async () => {
      const whLow = makeWarehouse(WH_LOW, 'WH-LOW')
      const whHigh = makeWarehouse(WH_HIGH, 'WH-HIGH')
      const loc = makeLocation({ id: LOC_PARENT, warehouse: whHigh, code: 'BIN-01' })
      const world = createTransactionalWorld({ warehouses: [whLow, whHigh], locations: [loc] })

      let releaseFirstHolder!: () => void
      const firstHolderReady = new Promise<void>((resolve) => {
        releaseFirstHolder = resolve
      })
      let moveLockedWhLow!: () => void
      const moveHasWhLow = new Promise<void>((resolve) => {
        moveLockedWhLow = resolve
      })

      const moveSession = world.createSession({
        onAfterLock: async (key) => {
          if (key === `warehouse:${WH_LOW}`) {
            moveLockedWhLow()
            await firstHolderReady
          }
        },
      })
      const deleteSession = world.createSession()

      const movePromise = commandRegistry
        .get('wms.locations.update')!
        .execute({ id: LOC_PARENT, warehouseId: WH_LOW } as never, moveSession.ctx as never)
      await moveHasWhLow

      // Start delete while move holds WH_LOW (and before move locks WH_HIGH + LOC_PARENT).
      const deletePromise = commandRegistry
        .get('wms.locations.delete')!
        .execute({ id: LOC_PARENT } as never, deleteSession.ctx as never)
        .catch((e: unknown) => e)

      releaseFirstHolder()
      const [moveResult, deleteOutcome] = await Promise.all([movePromise, deletePromise])

      expect(moveResult).toEqual({ locationId: LOC_PARENT })
      expect(loc.warehouse.id).toBe(WH_LOW)
      // Delete either saw the location already moved (409 location_moved) or ran cleanly after; never deadlocked.
      if (deleteOutcome instanceof CrudHttpError) {
        expect(deleteOutcome.status).toBe(409)
        expect(deleteOutcome.body).toMatchObject({ code: 'location_moved' })
      }
      // Every transaction acquired warehouse lock(s) before location lock.
      for (const txId of [moveSession.tx, deleteSession.tx]) {
        const txLocks = world.locks.history.filter((entry) => entry.tx === txId).map((entry) => entry.key)
        const firstLocIdx = txLocks.findIndex((k) => k.startsWith('location:'))
        const lastWhIdx = txLocks.reduce((acc, k, idx) => (k.startsWith('warehouse:') ? idx : acc), -1)
        if (firstLocIdx !== -1) {
          expect(lastWhIdx).toBeLessThan(firstLocIdx)
        }
      }
    })
  })

  describe('serialize receipts with location warehouse moves (#11985)', () => {
    it('refuses a concurrent receipt into the old warehouse once the location move commits under the shared warehouse lock', async () => {
      const whLow = makeWarehouse(WH_LOW, 'WH-LOW')
      const whHigh = makeWarehouse(WH_HIGH, 'WH-HIGH')
      const loc = makeLocation({ id: LOC_PARENT, warehouse: whLow, code: 'BIN-01' })
      const world = createTransactionalWorld({ warehouses: [whLow, whHigh], locations: [loc] })

      let releaseMove!: () => void
      const waitMove = new Promise<void>((resolve) => {
        releaseMove = resolve
      })
      let moveLockedWhLow!: () => void
      const moveHoldingLock = new Promise<void>((resolve) => {
        moveLockedWhLow = resolve
      })

      const moveSession = world.createSession({
        onAfterLock: async (key) => {
          if (key === `warehouse:${WH_LOW}`) {
            moveLockedWhLow()
            await waitMove
          }
        },
      })
      const receiveSession = world.createSession()

      const movePromise = commandRegistry
        .get('wms.locations.update')!
        .execute({ id: LOC_PARENT, warehouseId: WH_HIGH } as never, moveSession.ctx as never)
      await moveHoldingLock

      const receivePromise = commandRegistry
        .get('wms.inventory.receive')!
        .execute(
          {
            organizationId: ORG,
            tenantId: TENANT,
            warehouseId: WH_LOW,
            locationId: LOC_PARENT,
            catalogVariantId: VARIANT_ID,
            quantity: 5,
            reason: 'po_receipt',
            referenceType: 'manual',
            referenceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            performedBy: USER,
          } as never,
          receiveSession.ctx as never,
        )
        .catch((e: unknown) => e)

      releaseMove()
      const [moveResult, receiveOutcome] = await Promise.all([movePromise, receivePromise])

      expect(moveResult).toEqual({ locationId: LOC_PARENT })
      expect(loc.warehouse.id).toBe(WH_HIGH)
      expect(receiveOutcome).toBeInstanceOf(CrudHttpError)
      expect((receiveOutcome as CrudHttpError).status).toBe(422)
      expect((receiveOutcome as CrudHttpError).body).toMatchObject({ error: 'invalid_location' })
      expect(world.balances).toHaveLength(0)
    })
  })

  describe('serialize child creation with parent location moves and archives (#11903, #11902)', () => {
    it('locks warehouse then parent location during child creation and refuses when a concurrent parent move commits first', async () => {
      const whLow = makeWarehouse(WH_LOW, 'WH-LOW')
      const whHigh = makeWarehouse(WH_HIGH, 'WH-HIGH')
      const parent = makeLocation({ id: LOC_PARENT, warehouse: whLow, code: 'RACK-01' })
      const world = createTransactionalWorld({ warehouses: [whLow, whHigh], locations: [parent] })

      let releaseMove!: () => void
      const waitMove = new Promise<void>((resolve) => {
        releaseMove = resolve
      })
      let moveLockedWhLow!: () => void
      const moveHoldingLock = new Promise<void>((resolve) => {
        moveLockedWhLow = resolve
      })

      const moveSession = world.createSession({
        onAfterLock: async (key) => {
          if (key === `warehouse:${WH_LOW}`) {
            moveLockedWhLow()
            await waitMove
          }
        },
      })
      const createChildSession = world.createSession()

      const movePromise = commandRegistry
        .get('wms.locations.update')!
        .execute({ id: LOC_PARENT, warehouseId: WH_HIGH } as never, moveSession.ctx as never)
      await moveHoldingLock

      const childPromise = commandRegistry
        .get('wms.locations.create')!
        .execute(
          {
            organizationId: ORG,
            tenantId: TENANT,
            warehouseId: WH_LOW,
            parentId: LOC_PARENT,
            code: 'BIN-01',
            type: 'bin',
          } as never,
          createChildSession.ctx as never,
        )
        .catch((e: unknown) => e)

      releaseMove()
      const [moveResult, childOutcome] = await Promise.all([movePromise, childPromise])

      expect(moveResult).toEqual({ locationId: LOC_PARENT })
      expect(parent.warehouse.id).toBe(WH_HIGH)
      expect(childOutcome).toBeInstanceOf(CrudHttpError)
      expect((childOutcome as CrudHttpError).status).toBe(422)
      expect(world.locations.has(LOC_CHILD)).toBe(false)
      expect(
        world.locks.history
          .filter((entry) => entry.tx === createChildSession.tx)
          .map((entry) => entry.key),
      ).toEqual([`warehouse:${WH_LOW}`, `location:${LOC_PARENT}`])
    })

    it('serializes child creation and parent archive so only one succeeds', async () => {
      const whLow = makeWarehouse(WH_LOW, 'WH-LOW')
      const parent = makeLocation({ id: LOC_PARENT, warehouse: whLow, code: 'RACK-01' })
      const world = createTransactionalWorld({ warehouses: [whLow], locations: [parent] })

      let releaseChildCreate!: () => void
      const waitChildCreate = new Promise<void>((resolve) => {
        releaseChildCreate = resolve
      })
      let childLockedParent!: () => void
      const childHoldingLock = new Promise<void>((resolve) => {
        childLockedParent = resolve
      })

      const createChildSession = world.createSession({
        onAfterLock: async (key) => {
          if (key === `location:${LOC_PARENT}`) {
            childLockedParent()
            await waitChildCreate
          }
        },
      })
      const deleteParentSession = world.createSession()

      const childPromise = commandRegistry
        .get('wms.locations.create')!
        .execute(
          {
            organizationId: ORG,
            tenantId: TENANT,
            warehouseId: WH_LOW,
            parentId: LOC_PARENT,
            code: 'BIN-01',
            type: 'bin',
          } as never,
          createChildSession.ctx as never,
        )
      await childHoldingLock

      const deletePromise = commandRegistry
        .get('wms.locations.delete')!
        .execute({ id: LOC_PARENT } as never, deleteParentSession.ctx as never)
        .catch((e: unknown) => e)

      releaseChildCreate()
      const [childResult, deleteOutcome] = await Promise.all([childPromise, deletePromise])

      expect(childResult).toEqual({ locationId: LOC_CHILD })
      expect(deleteOutcome).toBeInstanceOf(CrudHttpError)
      expect((deleteOutcome as CrudHttpError).status).toBe(409)
      expect((deleteOutcome as CrudHttpError).body).toMatchObject({ code: 'location_has_children' })
      expect(parent.deletedAt).toBeNull()
    })
  })
})
