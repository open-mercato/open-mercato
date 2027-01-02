/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Warehouse } from '../../data/entities'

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
const OTHER_ORG = '44444444-4444-4444-8444-444444444444'
const WAREHOUSE_ID = '33333333-3333-4333-8333-333333333333'
const REUSER_ID = '66666666-6666-4666-8666-666666666666'

type WarehouseRow = {
  id: string
  organizationId: string
  tenantId: string
  name: string
  code: string
  isActive: boolean
  isPrimary: boolean
  deletedAt: Date | null
  addressLine1: string | null
  city: string | null
  postalCode: string | null
  country: string | null
  timezone: string | null
  metadata: null
  createdAt: Date
  updatedAt: Date
}

function buildWarehouse(overrides: Partial<WarehouseRow> = {}): WarehouseRow {
  return {
    id: WAREHOUSE_ID,
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Main DC',
    code: 'MAIN',
    isActive: true,
    isPrimary: false,
    deletedAt: null,
    addressLine1: null,
    city: null,
    postalCode: null,
    country: null,
    timezone: null,
    metadata: null,
    createdAt: new Date('2026-04-15T00:00:00.000Z'),
    updatedAt: new Date('2026-04-15T00:00:00.000Z'),
    ...overrides,
  }
}

function snapshotOf(row: WarehouseRow) {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

function createStore(rows: WarehouseRow[]) {
  const em = {
    findOne: jest.fn(async (entity: unknown, filters: Record<string, unknown>) => {
      if (entity !== Warehouse) throw new Error('unexpected entity')
      return rows.find((row) =>
        Object.entries(filters).every(([field, value]) => Reflect.get(row, field) === value),
      ) ?? null
    }),
    find: jest.fn(async () => []),
    create: jest.fn(),
    persist: jest.fn(),
    nativeUpdate: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }
  return em
}

function createCtx(em: ReturnType<typeof createStore>) {
  return {
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    selectedOrganizationId: ORG,
    container: {
      resolve: (name: string) => {
        if (name === 'em') return { fork: () => em }
        if (name === 'dataEngine') {
          return {
            setCustomFields: jest.fn().mockResolvedValue(undefined),
            markOrmEntityChange: jest.fn(),
            flushOrmEntityChanges: jest.fn().mockResolvedValue(undefined),
          }
        }
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`unexpected resolve: ${name}`)
      },
    },
  }
}

type DeleteWarehouseHandler = {
  undo: (params: {
    input: Record<string, never>
    logEntry: { commandPayload: { undo: { before: ReturnType<typeof snapshotOf> } } }
    ctx: ReturnType<typeof createCtx>
    undoToken: string
  }) => Promise<void>
}

function undoDelete(em: ReturnType<typeof createStore>) {
  const handler = commandRegistry.get('wms.warehouses.delete') as unknown as DeleteWarehouseHandler
  return handler.undo({
    input: {},
    logEntry: { commandPayload: { undo: { before: snapshotOf(buildWarehouse()) } } },
    ctx: createCtx(em),
    undoToken: 'undo-delete',
  })
}

describe('wms.warehouses.delete undo — code reused since the delete', () => {
  beforeAll(async () => {
    await import('../configuration')
  })

  it('rejects the undo with 409 and keeps the warehouse deleted when another warehouse took its code', async () => {
    const deleted = buildWarehouse({ deletedAt: new Date('2026-05-01T00:00:00.000Z') })
    const reuser = buildWarehouse({ id: REUSER_ID, name: 'New main' })
    const em = createStore([deleted, reuser])

    const failure = await undoDelete(em).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(CrudHttpError)
    expect((failure as CrudHttpError).status).toBe(409)
    expect((failure as CrudHttpError).body).toEqual({ error: 'Warehouse code already exists in this organization.' })
    expect(deleted.deletedAt).toBeInstanceOf(Date)
    expect(reuser.deletedAt).toBeNull()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects the undo with 409 without recreating the warehouse when its row is gone and the code was taken', async () => {
    const reuser = buildWarehouse({ id: REUSER_ID, name: 'New main' })
    const em = createStore([reuser])

    const failure = await undoDelete(em).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(CrudHttpError)
    expect((failure as CrudHttpError).status).toBe(409)
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('restores the warehouse when its code is only used in another organization', async () => {
    const deleted = buildWarehouse({ deletedAt: new Date('2026-05-01T00:00:00.000Z') })
    const elsewhere = buildWarehouse({ id: REUSER_ID, organizationId: OTHER_ORG })
    const em = createStore([deleted, elsewhere])

    await undoDelete(em)

    expect(deleted.deletedAt).toBeNull()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})
