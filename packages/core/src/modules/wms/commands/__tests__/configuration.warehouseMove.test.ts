/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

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

type WarehouseRef = { id: string; organizationId: string; tenantId: string; deletedAt: null }

type LocationRecord = {
  id: string
  organizationId: string
  tenantId: string
  warehouse: WarehouseRef | string
  parent: LocationRecord | string | null
  code: string
  deletedAt: Date | null
}

type ZoneRecord = {
  id: string
  organizationId: string
  tenantId: string
  warehouse: WarehouseRef | string
  code: string
  deletedAt: Date | null
}

type CodeOwner = { warehouseId: string; code: string; id: string }

function warehouseRef(id: string): WarehouseRef {
  return { id, organizationId: ORG, tenantId: TENANT, deletedAt: null }
}

function locationRecord(overrides: Partial<LocationRecord> = {}): LocationRecord {
  return {
    id: LOCATION_ID,
    organizationId: ORG,
    tenantId: TENANT,
    warehouse: warehouseRef(SOURCE_WAREHOUSE_ID),
    parent: null,
    code: 'BIN-01',
    deletedAt: null,
    ...overrides,
  }
}

function createHarness(records: { locations?: LocationRecord[]; zones?: ZoneRecord[]; codes?: CodeOwner[] }) {
  const locations = records.locations ?? []
  const zones = records.zones ?? []
  const codes = records.codes ?? []
  const em = {
    findOne: jest.fn(async (_entity: unknown, filters: Record<string, unknown>) => {
      if (filters.code !== undefined && filters.warehouse !== undefined) {
        const owner = codes.find((entry) => entry.warehouseId === filters.warehouse && entry.code === filters.code)
        return owner ? { id: owner.id } : null
      }
      if (filters.id === SOURCE_WAREHOUSE_ID || filters.id === TARGET_WAREHOUSE_ID) {
        return warehouseRef(filters.id)
      }
      return locations.find((entry) => entry.id === filters.id) ?? zones.find((entry) => entry.id === filters.id) ?? null
    }),
    find: jest.fn(async () => []),
    flush: jest.fn(async () => undefined),
  }
  const dataEngine = {
    setCustomFields: jest.fn(async () => undefined),
    markOrmEntityChange: jest.fn(),
  }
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
  return { em, ctx }
}

function warehouseIdOf(record: { warehouse: WarehouseRef | string }): string {
  return typeof record.warehouse === 'string' ? record.warehouse : record.warehouse.id
}

describe('WMS location and zone update — moving to another warehouse', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('detaches a parent that stays behind in the previous warehouse when parentId is not resent', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const parent = locationRecord({ id: PARENT_ID, code: 'RACK-01' })
    const location = locationRecord({ parent })
    const harness = createHarness({ locations: [location, parent] })

    await handler.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID, code: 'BIN-01' } as never, harness.ctx as never)

    expect(warehouseIdOf(location)).toBe(TARGET_WAREHOUSE_ID)
    expect(location.parent).toBeNull()
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('detaches a stale parent that is only loaded as an id reference', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const parent = locationRecord({ id: PARENT_ID, code: 'RACK-01' })
    const location = locationRecord({ parent: PARENT_ID })
    const harness = createHarness({ locations: [location, parent] })

    await handler.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(location.parent).toBeNull()
  })

  it('keeps a parent that already belongs to the destination warehouse', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const parent = locationRecord({ id: PARENT_ID, code: 'RACK-01', warehouse: warehouseRef(TARGET_WAREHOUSE_ID) })
    const location = locationRecord({ parent })
    const harness = createHarness({ locations: [location, parent] })

    await handler.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(location.parent).toBe(parent)
  })

  it('detaches a parent that has been archived when the location moves', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const location = locationRecord({ parent: PARENT_ID })
    const harness = createHarness({ locations: [location] })

    await handler.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(location.parent).toBeNull()
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('leaves the parent and code untouched when warehouseId is resent unchanged', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const parent = locationRecord({ id: PARENT_ID, code: 'RACK-01', warehouse: warehouseRef(TARGET_WAREHOUSE_ID) })
    const location = locationRecord({ parent })
    const harness = createHarness({
      locations: [location, parent],
      codes: [{ warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-01', id: OTHER_ID }],
    })

    await handler.execute({ id: LOCATION_ID, warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-01' } as never, harness.ctx as never)

    expect(location.parent).toBe(parent)
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('restores the detached parent on undo', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const parent = locationRecord({ id: PARENT_ID, code: 'RACK-01' })
    const location = locationRecord({ parent })
    const harness = createHarness({ locations: [location, parent] })

    await handler.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)
    expect(location.parent).toBeNull()

    const before = {
      id: LOCATION_ID,
      organizationId: ORG,
      tenantId: TENANT,
      warehouseId: SOURCE_WAREHOUSE_ID,
      parentId: PARENT_ID,
      code: 'BIN-01',
      type: 'bin',
      isActive: true,
      capacityUnits: null,
      capacityWeight: null,
      constraints: null,
      metadata: null,
      createdAt: '2026-04-15T00:00:00.000Z',
      updatedAt: '2026-04-16T00:00:00.000Z',
    }
    await handler.undo!({
      input: { id: LOCATION_ID },
      logEntry: { commandPayload: { undo: { before } } },
      ctx: harness.ctx,
      undoToken: 'token-1',
    } as never)

    expect(warehouseIdOf(location)).toBe(SOURCE_WAREHOUSE_ID)
    expect(location.parent).toBe(parent)
  })

  it('still rejects an explicit parentId from another warehouse with 422', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const parent = locationRecord({ id: PARENT_ID, code: 'RACK-01' })
    const location = locationRecord()
    const harness = createHarness({ locations: [location, parent] })

    await expect(
      handler.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID, parentId: PARENT_ID } as never, harness.ctx as never),
    ).rejects.toMatchObject({ status: 422 })
    expect(harness.em.flush).not.toHaveBeenCalled()
  })

  it('rejects with 409 before flushing when the unchanged location code is already used in the destination warehouse', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const location = locationRecord()
    const harness = createHarness({
      locations: [location],
      codes: [{ warehouseId: TARGET_WAREHOUSE_ID, code: 'BIN-01', id: OTHER_ID }],
    })

    const execution = handler.execute(
      { id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID, code: 'BIN-01' } as never,
      harness.ctx as never,
    )

    await expect(execution).rejects.toBeInstanceOf(CrudHttpError)
    await expect(execution).rejects.toMatchObject({ status: 409 })
    expect(harness.em.flush).not.toHaveBeenCalled()
  })

  it('checks a changed code against the destination warehouse', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const location = locationRecord()
    const harness = createHarness({
      locations: [location],
      codes: [{ warehouseId: TARGET_WAREHOUSE_ID, code: 'BIN-02', id: OTHER_ID }],
    })

    await expect(
      handler.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID, code: 'BIN-02' } as never, harness.ctx as never),
    ).rejects.toMatchObject({ status: 409 })
    expect(harness.em.flush).not.toHaveBeenCalled()
  })

  it('moves a location whose code is free in the destination warehouse', async () => {
    const handler = commandRegistry.get('wms.locations.update')!
    const location = locationRecord()
    const harness = createHarness({
      locations: [location],
      codes: [{ warehouseId: SOURCE_WAREHOUSE_ID, code: 'BIN-01', id: LOCATION_ID }],
    })

    await handler.execute({ id: LOCATION_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(warehouseIdOf(location)).toBe(TARGET_WAREHOUSE_ID)
    expect(location.code).toBe('BIN-01')
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('rejects with 409 before flushing when the unchanged zone code is already used in the destination warehouse', async () => {
    const handler = commandRegistry.get('wms.zones.update')!
    const zone: ZoneRecord = {
      id: ZONE_ID,
      organizationId: ORG,
      tenantId: TENANT,
      warehouse: warehouseRef(SOURCE_WAREHOUSE_ID),
      code: 'PICK',
      deletedAt: null,
    }
    const harness = createHarness({
      zones: [zone],
      codes: [{ warehouseId: TARGET_WAREHOUSE_ID, code: 'PICK', id: OTHER_ID }],
    })

    const execution = handler.execute(
      { id: ZONE_ID, warehouseId: TARGET_WAREHOUSE_ID, code: 'PICK' } as never,
      harness.ctx as never,
    )

    await expect(execution).rejects.toBeInstanceOf(CrudHttpError)
    await expect(execution).rejects.toMatchObject({ status: 409 })
    expect(harness.em.flush).not.toHaveBeenCalled()
  })

  it('moves a zone whose code is free in the destination warehouse', async () => {
    const handler = commandRegistry.get('wms.zones.update')!
    const zone: ZoneRecord = {
      id: ZONE_ID,
      organizationId: ORG,
      tenantId: TENANT,
      warehouse: warehouseRef(SOURCE_WAREHOUSE_ID),
      code: 'PICK',
      deletedAt: null,
    }
    const harness = createHarness({ zones: [zone] })

    await handler.execute({ id: ZONE_ID, warehouseId: TARGET_WAREHOUSE_ID } as never, harness.ctx as never)

    expect(warehouseIdOf(zone)).toBe(TARGET_WAREHOUSE_ID)
    expect(zone.code).toBe('PICK')
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })
})
