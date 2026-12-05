/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Asn, ReceivingLine, Warehouse, WarehouseLocation } from '../../data/entities'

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
const ASN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LINE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const VARIANT_ID = '33333333-3333-4333-8333-333333333333'
const WH_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_WH_ID = '77777777-7777-4777-8777-777777777777'
const STAGING_ID = '66666666-6666-4666-8666-666666666666'
const OTHER_STAGING_ID = '88888888-8888-4888-8888-888888888888'
const STAMP = new Date('2026-08-01T00:00:00.000Z')
const SCOPE = { tenantId: TENANT, organizationId: ORG }

type LocationFixture = { id: string; warehouse: { id: string }; type: string; isActive: boolean }

function location(overrides: Partial<LocationFixture> = {}) {
  return { ...SCOPE, id: STAGING_ID, warehouse: { id: WH_ID }, type: 'staging', isActive: true, deletedAt: null, ...overrides }
}

function receivingLine(targetStagingLocationId: string | null) {
  return {
    ...SCOPE,
    id: LINE_ID,
    asn: ASN_ID,
    catalogVariantId: VARIANT_ID,
    expectedQty: '10',
    receivedQty: '0',
    lotNumber: null,
    serialNumbers: null,
    qcStatus: 'pending',
    targetStagingLocationId,
    rejectionReason: null,
    metadata: null,
    createdAt: STAMP,
    updatedAt: STAMP,
    deletedAt: null as Date | null,
  }
}

function setup(options: { line?: ReturnType<typeof receivingLine>; locations?: LocationFixture[] } = {}) {
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: LINE_ID, ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    fork: jest.fn(),
    transactional: jest.fn(),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (cb: (trx: typeof em) => Promise<unknown>) => cb(em))
  const asn = { ...SCOPE, id: ASN_ID, warehouse: { id: WH_ID }, status: 'draft', createdAt: STAMP, updatedAt: STAMP, deletedAt: null }
  findOneWithDecryption.mockImplementation(async (_em, entity, where: { id?: string }) => {
    if (entity === Asn) return asn
    if (entity === Warehouse) return { ...SCOPE, id: WH_ID, deletedAt: null }
    if (entity === ReceivingLine) return options.line ?? null
    if (entity === WarehouseLocation) {
      const wanted = String(where?.id ?? '').toLowerCase()
      return options.locations?.find((entry) => entry.id === wanted) ?? null
    }
    return null
  })
  findWithDecryption.mockImplementation(async () => [])
  const ctx = {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: '99999999-9999-4999-8999-999999999999', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
  const execute = (id: string, input: Record<string, unknown>) =>
    commandRegistry.get(id)!.execute!(input, ctx as never)
  const undoUpdate = (before: ReturnType<typeof receivingLine>) =>
    commandRegistry.get('wms.receiving-lines.update')!.undo!({
      logEntry: { commandPayload: { undo: { before } } },
      ctx,
    } as never)
  const locationLookups = () =>
    findOneWithDecryption.mock.calls.filter(([, entity]) => entity === WarehouseLocation).length
  return { em, execute, undoUpdate, locationLookups }
}

const createLineInput = (targetStagingLocationId: string) => ({
  ...SCOPE,
  asnId: ASN_ID,
  catalogVariantId: VARIANT_ID,
  expectedQty: 10,
  targetStagingLocationId,
})

const createAsnInput = (warehouseId: string, lines: Array<Record<string, unknown>>) => ({
  ...SCOPE,
  warehouseId,
  expectedAt: '2026-08-20',
  lines: lines.map((line) => ({ catalogVariantId: VARIANT_ID, expectedQty: 5, ...line })),
})

describe('ASN receiving-line staging location validation', () => {
  beforeAll(async () => {
    await import('../asn')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
  })

  it.each([
    ['belongs to another warehouse', [location({ warehouse: { id: OTHER_WH_ID } })], { status: 422, body: { error: 'invalid_location' } }],
    ['is not a staging or dock location', [location({ type: 'bin' })], { status: 422, body: { error: 'invalid_staging_location' } }],
    ['does not exist', [], { status: 404 }],
  ])('wms.receiving-lines.create rejects a staging location that %s', async (_label, locations, expected) => {
    const { em, execute } = setup({ locations })
    await expect(execute('wms.receiving-lines.create', createLineInput(STAGING_ID))).rejects.toMatchObject(expected)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('wms.receiving-lines.create accepts an inactive dock in the ASN warehouse, leaving the active check to receive', async () => {
    const { em, execute } = setup({ locations: [location({ type: 'dock', isActive: false })] })
    await expect(
      execute('wms.receiving-lines.create', createLineInput(STAGING_ID.toUpperCase())),
    ).resolves.toEqual({ lineId: LINE_ID })
    expect(em.flush).toHaveBeenCalled()
  })

  it('wms.asns.create rejects a line staging location from another warehouse before writing', async () => {
    const { em, execute } = setup({ locations: [location({ warehouse: { id: OTHER_WH_ID } })] })
    await expect(
      execute('wms.asns.create', createAsnInput(WH_ID, [{ targetStagingLocationId: STAGING_ID }])),
    ).rejects.toMatchObject({ status: 422, body: { error: 'invalid_location' } })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('wms.asns.create checks each distinct staging location once and accepts an upper-case warehouse id', async () => {
    const { execute, locationLookups } = setup({ locations: [location()] })
    const lines = [{ targetStagingLocationId: STAGING_ID.toUpperCase() }, { targetStagingLocationId: STAGING_ID }]
    await expect(execute('wms.asns.create', createAsnInput(WH_ID.toUpperCase(), lines))).resolves.toMatchObject({
      lineIds: [LINE_ID, LINE_ID],
    })
    expect(locationLookups()).toBe(1)
  })

  it('wms.asns.create does not look up locations for lines without a staging location', async () => {
    const { execute, locationLookups } = setup()
    await expect(execute('wms.asns.create', createAsnInput(WH_ID, [{}]))).resolves.toMatchObject({ lineIds: [LINE_ID] })
    expect(locationLookups()).toBe(0)
  })

  it('wms.receiving-lines.update rejects switching to a staging location from another warehouse', async () => {
    const { em, execute } = setup({
      line: receivingLine(STAGING_ID),
      locations: [location({ id: OTHER_STAGING_ID, warehouse: { id: OTHER_WH_ID } })],
    })
    await expect(
      execute('wms.receiving-lines.update', { id: LINE_ID, targetStagingLocationId: OTHER_STAGING_ID }),
    ).rejects.toMatchObject({ status: 422, body: { error: 'invalid_location' } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('wms.receiving-lines.update accepts switching to another staging location in the ASN warehouse', async () => {
    const line = receivingLine(STAGING_ID)
    const { em, execute, locationLookups } = setup({ line, locations: [location({ id: OTHER_STAGING_ID })] })
    await expect(
      execute('wms.receiving-lines.update', { id: LINE_ID, targetStagingLocationId: OTHER_STAGING_ID }),
    ).resolves.toEqual({ lineId: LINE_ID })
    expect(line.targetStagingLocationId).toBe(OTHER_STAGING_ID)
    expect(locationLookups()).toBe(1)
    expect(em.flush).toHaveBeenCalled()
  })

  it.each([
    ['keeps an unchanged staging location', { targetStagingLocationId: STAGING_ID.toUpperCase() }, STAGING_ID.toUpperCase()],
    ['clears the staging location', { targetStagingLocationId: null }, null],
    ['omits the staging location', {}, STAGING_ID],
  ])('wms.receiving-lines.update %s without a location lookup', async (_label, patch, expected) => {
    const line = receivingLine(STAGING_ID)
    const { execute, locationLookups } = setup({ line, locations: [location({ warehouse: { id: OTHER_WH_ID } })] })
    await expect(
      execute('wms.receiving-lines.update', { id: LINE_ID, expectedQty: 12, ...patch }),
    ).resolves.toEqual({ lineId: LINE_ID })
    expect(line.expectedQty).toBe('12')
    expect(line.targetStagingLocationId).toBe(expected)
    expect(locationLookups()).toBe(0)
  })

  it('wms.receiving-lines.update undo restores a previous staging location that is still valid', async () => {
    const line = receivingLine(OTHER_STAGING_ID)
    const { em, undoUpdate, locationLookups } = setup({ line, locations: [location()] })
    await undoUpdate(receivingLine(STAGING_ID))
    expect(line.targetStagingLocationId).toBe(STAGING_ID)
    expect(locationLookups()).toBe(1)
    expect(em.flush).toHaveBeenCalled()
  })

  it('wms.receiving-lines.update undo refuses to restore a staging location that is no longer valid', async () => {
    const line = receivingLine(OTHER_STAGING_ID)
    const { em, undoUpdate } = setup({ line, locations: [location({ type: 'bin' })] })
    await expect(undoUpdate(receivingLine(STAGING_ID))).rejects.toMatchObject({
      status: 422,
      body: { error: 'invalid_staging_location' },
    })
    expect(line.targetStagingLocationId).toBe(OTHER_STAGING_ID)
    expect(em.flush).not.toHaveBeenCalled()
  })
})
