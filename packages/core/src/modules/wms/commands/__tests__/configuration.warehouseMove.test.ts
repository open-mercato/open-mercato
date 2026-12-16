/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'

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
  findOneWithDecryption: (emInstance: { findOne: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
  findWithDecryption: (emInstance: { find: (...args: unknown[]) => unknown }, entity: unknown, filters: unknown) =>
    emInstance.find(entity, filters),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const SOURCE_WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const TARGET_WAREHOUSE_ID = '44444444-4444-4444-8444-444444444444'
const LOCATION_ID = '55555555-5555-4555-8555-555555555555'
const PARENT_ID = '66666666-6666-4666-8666-666666666666'
const OTHER_ID = '77777777-7777-4777-8777-777777777777'
const ZONE_ID = '88888888-8888-4888-8888-888888888888'
const CHILD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

type WarehouseRef = { id: string; organizationId: string; tenantId: string; deletedAt: null }
type ScopedRecord = {
  id: string
  organizationId: string
  tenantId: string
  warehouse?: WarehouseRef
  parent?: ScopedRecord | null
  code?: string
  isActive?: boolean
  createdAt?: Date
  updatedAt?: Date
  deletedAt?: Date | null
}
type CodeOwner = { warehouseId: string; code: string; id: string }

function warehouseRef(id: string): WarehouseRef {
  return { id, organizationId: ORG, tenantId: TENANT, deletedAt: null }
}

function record(overrides: Partial<ScopedRecord> = {}): ScopedRecord {
  const timestamps = { createdAt: new Date('2026-04-15T00:00:00.000Z'), updatedAt: new Date('2026-04-16T00:00:00.000Z') }
  return { id: LOCATION_ID, organizationId: ORG, tenantId: TENANT, warehouse: warehouseRef(SOURCE_WAREHOUSE_ID), parent: null, code: 'BIN-01', deletedAt: null, ...timestamps, ...overrides }
}

function idReference(id: string): ScopedRecord {
  return { id, organizationId: ORG, tenantId: TENANT }
}

function createHarness(stored: ScopedRecord[], codes: CodeOwner[] = []) {
  const em = {
    findOne: jest.fn(async (_entity: unknown, filters: Record<string, unknown>) => {
      if (filters.code !== undefined && filters.warehouse !== undefined) {
        const owner = codes.find((entry) => entry.warehouseId === filters.warehouse && entry.code === filters.code)
        return owner ? { id: owner.id } : null
      }
      if (filters.parent !== undefined) {
        const excludedWarehouseId = (filters.warehouse as { $ne?: string } | undefined)?.$ne
        return stored.find((entry) => entry.parent?.id === filters.parent && entry.warehouse?.id !== excludedWarehouseId && !(filters.deletedAt === null && entry.deletedAt)) ?? null
      }
      if (filters.id === SOURCE_WAREHOUSE_ID || filters.id === TARGET_WAREHOUSE_ID) return warehouseRef(filters.id)
      return stored.find((entry) => entry.id === filters.id && !(filters.deletedAt === null && entry.deletedAt)) ?? null
    }),
    find: jest.fn(async () => []),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }
  const dataEngine = { setCustomFields: jest.fn(async () => undefined), markOrmEntityChange: jest.fn() }
  const ctx = {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'dataEngine') return dataEngine
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
  return { em, ctx, codes }
}

async function moveAndUndo(
  commandId: string,
  input: Record<string, unknown>,
  harness: ReturnType<typeof createHarness>,
  beforeUndo: () => void,
) {
  const handler = commandRegistry.get(commandId)!
  const snapshots = await handler.prepare!(input as never, harness.ctx as never)
  await handler.execute(input as never, harness.ctx as never)
  beforeUndo()
  return handler.undo!({ input, ctx: harness.ctx, logEntry: { commandPayload: { undo: snapshots } } } as never)
}

describe('WMS location and zone update — moving to another warehouse', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('detaches a parent that stays behind in the previous warehouse when parentId is not resent', async () => {
    const location = record({ parent: idReference(PARENT_ID) })
    const harness = createHarness([location, record({ id: PARENT_ID, code: 'RACK-01' })])

    await commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID, code: 'BIN-01' } as never, harness.ctx as never)

    expect(location.warehouse?.id).toBe(TARGET_WAREHOUSE_ID)
    expect(location.parent).toBeNull()
  })

  it('detaches an archived parent even when it sits in the destination warehouse', async () => {
    const location = record({ parent: idReference(PARENT_ID) })
    const harness = createHarness([location, record({ id: PARENT_ID, warehouse: warehouseRef(TARGET_WAREHOUSE_ID), deletedAt: new Date() })])

    await commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(location.parent).toBeNull()
  })

  it('keeps a parent that already belongs to the destination warehouse', async () => {
    const parent = record({ id: PARENT_ID, code: 'RACK-01', warehouse: warehouseRef(TARGET_WAREHOUSE_ID) })
    const location = record({ parent })
    const harness = createHarness([location, parent])

    await commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(location.parent).toBe(parent)
  })

  it('leaves the parent alone and skips the code check when warehouseId is resent unchanged', async () => {
    const parent = record({ id: PARENT_ID, code: 'RACK-01', warehouse: warehouseRef(TARGET_WAREHOUSE_ID) })
    const location = record({ parent })
    const harness = createHarness([location, parent], [{ warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-01', id: OTHER_ID }])

    await commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-01' } as never, harness.ctx as never)

    expect(location.parent).toBe(parent)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('still rejects an explicit parentId from another warehouse with 422', async () => {
    const harness = createHarness([record(), record({ id: PARENT_ID, code: 'RACK-01' })])

    await expect(
      commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID, parentId: PARENT_ID } as never, harness.ctx as never),
    ).rejects.toMatchObject({ status: 422 })
    expect(harness.em.flush).not.toHaveBeenCalled()
  })

  it('restores the detached parent when the move is undone', async () => {
    const parent = record({ id: PARENT_ID, code: 'RACK-01' })
    const location = record({ parent })
    const harness = createHarness([location, parent])

    await moveAndUndo('wms.locations.update', { id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID }, harness, () => {
      expect(location.parent).toBeNull()
    })

    expect(location.warehouse?.id).toBe(SOURCE_WAREHOUSE_ID)
    expect(location.parent).toBe(parent)
  })

  it('does not re-attach a parent on undo once that parent has moved to another warehouse', async () => {
    const parent = record({ id: PARENT_ID, code: 'RACK-01' })
    const location = record({ parent })
    const harness = createHarness([location, parent])

    await moveAndUndo('wms.locations.update', { id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID }, harness, () => {
      parent.warehouse = warehouseRef(TARGET_WAREHOUSE_ID)
    })

    expect(location.warehouse?.id).toBe(SOURCE_WAREHOUSE_ID)
    expect(location.parent).toBeNull()
  })

  it('does not re-attach a parent from another warehouse when a location delete is undone', async () => {
    const parent = record({ id: PARENT_ID, code: 'RACK-01' })
    const location = record({ parent })
    const harness = createHarness([location, parent])

    await moveAndUndo('wms.locations.delete', { id: LOCATION_ID }, harness, () => {
      parent.warehouse = warehouseRef(TARGET_WAREHOUSE_ID)
    })

    expect(location.deletedAt).toBeNull()
    expect(location.parent).toBeNull()
  })

  it('rejects the undo of a location move with 409 when its old code was taken in the meantime', async () => {
    const location = record()
    const harness = createHarness([location])

    const undo = moveAndUndo('wms.locations.update', { id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID }, harness, () => {
      harness.codes.push({ warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-01', id: OTHER_ID })
    })

    await expect(undo).rejects.toMatchObject({ status: 409 })
    expect(location.warehouse?.id).toBe(TARGET_WAREHOUSE_ID)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses with 409 to move a location that still has child locations, inactive ones included', async () => {
    const location = record()
    const harness = createHarness([location, record({ id: CHILD_ID, code: 'BIN-01-A', parent: idReference(LOCATION_ID), isActive: false })])

    await expect(
      commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never),
    ).rejects.toMatchObject({ status: 409, body: { code: 'location_has_children' } })
    expect(location.warehouse?.id).toBe(SOURCE_WAREHOUSE_ID)
    expect(harness.em.flush).not.toHaveBeenCalled()
    expect(harness.em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ parent: LOCATION_ID, warehouse: { $ne: TARGET_WAREHOUSE_ID }, tenantId: TENANT, organizationId: ORG, deletedAt: null }),
    )
  })

  it('moves a location back into the warehouse its child locations were left in', async () => {
    const location = record({ warehouse: warehouseRef(TARGET_WAREHOUSE_ID) })
    const harness = createHarness([location, record({ id: CHILD_ID, code: 'BIN-01-A', parent: idReference(LOCATION_ID) })])

    await commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: SOURCE_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(location.warehouse?.id).toBe(SOURCE_WAREHOUSE_ID)
  })

  it('moves a location whose only child location is archived', async () => {
    const location = record()
    const harness = createHarness([location, record({ id: CHILD_ID, code: 'BIN-01-A', parent: idReference(LOCATION_ID), deletedAt: new Date() })])

    await commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(location.warehouse?.id).toBe(TARGET_WAREHOUSE_ID)
  })

  it('still updates a location with child locations when its warehouse is resent unchanged', async () => {
    const location = record()
    const harness = createHarness([location, record({ id: CHILD_ID, code: 'BIN-01-A', parent: idReference(LOCATION_ID) })])

    await commandRegistry.get('wms.locations.update')!.execute({ id: LOCATION_ID, warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-02' } as never, harness.ctx as never)

    expect(location.code).toBe('BIN-02')
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses with 409 to undo a move once a child location was added under it in the new warehouse', async () => {
    const location = record()
    const stored = [location]
    const harness = createHarness(stored)

    const undo = moveAndUndo('wms.locations.update', { id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID }, harness, () => {
      stored.push(record({ id: CHILD_ID, code: 'BIN-01-A', warehouse: warehouseRef(TARGET_WAREHOUSE_ID), parent: idReference(LOCATION_ID) }))
    })

    await expect(undo).rejects.toMatchObject({ status: 409, body: { code: 'location_has_children' } })
    expect(location.warehouse?.id).toBe(TARGET_WAREHOUSE_ID)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('refuses with 409 to undo the move of an archived location whose child stayed in the new warehouse', async () => {
    const location = record()
    const stored = [location]
    const harness = createHarness(stored)

    const undo = moveAndUndo('wms.locations.update', { id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID }, harness, () => {
      stored.push(record({ id: CHILD_ID, code: 'BIN-01-A', warehouse: warehouseRef(TARGET_WAREHOUSE_ID), parent: idReference(LOCATION_ID) }))
      location.deletedAt = new Date()
    })

    await expect(undo).rejects.toMatchObject({ status: 409, body: { code: 'location_has_children' } })
    expect(location.warehouse?.id).toBe(TARGET_WAREHOUSE_ID)
    expect(location.deletedAt).not.toBeNull()
  })

  it('rejects the undo of a zone move with 409 when its old code was taken in the meantime', async () => {
    const zone = record({ id: ZONE_ID, code: 'PICK' })
    const harness = createHarness([zone])

    const undo = moveAndUndo('wms.zones.update', { id: ZONE_ID, warehouseId: TARGET_WAREHOUSE_ID }, harness, () => {
      harness.codes.push({ warehouseId: SOURCE_WAREHOUSE_ID, code: 'PICK', id: OTHER_ID })
    })

    await expect(undo).rejects.toMatchObject({ status: 409 })
    expect(zone.warehouse?.id).toBe(TARGET_WAREHOUSE_ID)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })
})

describe('WMS location and zone delete undo — code reused since the delete', () => {
  beforeAll(async () => {
    await import('../configuration')
  })

  it('rejects the undo of a location delete with 409 when its code was reused in the meantime', async () => {
    const location = record()
    const harness = createHarness([location])

    const undo = moveAndUndo('wms.locations.delete', { id: LOCATION_ID }, harness, () => {
      harness.codes.push({ warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-01', id: OTHER_ID })
    })

    await expect(undo).rejects.toMatchObject({
      status: 409,
      body: { error: 'Location code already exists in this warehouse.', code: 'location_code_exists' },
    })
    expect(location.deletedAt).toBeInstanceOf(Date)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('rejects the undo of a zone delete with 409 when its code was reused in the meantime', async () => {
    const zone = record({ id: ZONE_ID, code: 'PICK' })
    const harness = createHarness([zone])

    const undo = moveAndUndo('wms.zones.delete', { id: ZONE_ID }, harness, () => {
      harness.codes.push({ warehouseId: SOURCE_WAREHOUSE_ID, code: 'PICK', id: OTHER_ID })
    })

    await expect(undo).rejects.toMatchObject({
      status: 409,
      body: { error: 'Zone code already exists in this warehouse.', code: 'zone_code_exists' },
    })
    expect(zone.deletedAt).toBeInstanceOf(Date)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('restores a deleted zone when its code is still free', async () => {
    const zone = record({ id: ZONE_ID, code: 'PICK' })
    const harness = createHarness([zone])

    await moveAndUndo('wms.zones.delete', { id: ZONE_ID }, harness, () => {
      expect(zone.deletedAt).toBeInstanceOf(Date)
    })

    expect(zone.deletedAt).toBeNull()
    expect(harness.em.flush).toHaveBeenCalledTimes(2)
  })
})
