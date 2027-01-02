/** @jest-environment node */

import fs from 'node:fs'
import path from 'node:path'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import {
  enforceCommandReplayAuthorization,
  evaluateCommandReplayAuthorization,
} from '@open-mercato/shared/lib/commands/replay-authorization'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  assertCommandFeatures,
  withRequiredFeatures,
  type CommandFeatureScope,
} from '../featureGuard'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const findOneWithDecryptionMock = jest.fn(async () => null)

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...(args as [])),
  findWithDecryption: jest.fn(async () => []),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_A = '22222222-2222-4222-8222-222222222221'
const ORG_B = ORG
const USER = '33333333-3333-4333-8333-333333333333'
const LOCATION_ID = '44444444-4444-4444-8444-444444444444'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const VARIANT_ID = '66666666-6666-4666-8666-666666666666'
const ASN_ID = '77777777-7777-4777-8777-777777777777'
const LINE_ID = '88888888-8888-4888-8888-888888888888'
const TASK_ID = '99999999-9999-4999-8999-999999999999'
const RESERVATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RECORD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

type RbacCheck = (userId: string, required: string[], scope: { tenantId: string | null; organizationId: string | null }) => Promise<boolean>

function createCtx(options: {
  auth?: Record<string, unknown> | null
  rbac?: { userHasAllFeatures: RbacCheck } | null
  selectedOrganizationId?: string | null
  organizationIds?: string[] | null
  organizationScope?: Record<string, unknown> | null
  wmsReservationService?: Record<string, unknown>
}) {
  const em = {
    fork: () => em,
    findOne: jest.fn(async () => null),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    transactional: jest.fn(async (cb: (trx: typeof em) => Promise<unknown>) => cb(em)),
  }
  const resolve = jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'dataEngine') return {}
    if (name === 'wmsReservationService' && options.wmsReservationService) {
      return options.wmsReservationService
    }
    if (name === 'rbacService') {
      if (options.rbac === null) throw new Error('rbacService not registered')
      return options.rbac
    }
    throw new Error(`Unexpected resolve: ${name}`)
  })
  return {
    em,
    resolve,
    ctx: {
      container: { resolve },
      auth: options.auth === undefined ? { sub: USER, tenantId: TENANT, orgId: ORG } : options.auth,
      organizationScope: options.organizationScope === undefined ? null : options.organizationScope,
      selectedOrganizationId: options.selectedOrganizationId === undefined ? ORG : options.selectedOrganizationId,
      organizationIds: options.organizationIds === undefined ? [ORG] : options.organizationIds,
    },
  }
}

function grantOnly(granted: string[]): jest.MockedFunction<RbacCheck> {
  return jest.fn(async (_userId, required) => required.every((feature) => granted.includes(feature)))
}

function grantOnlyInOrg(orgId: string, granted: string[]): jest.MockedFunction<RbacCheck> {
  return jest.fn(async (_userId, required, scope) =>
    scope.organizationId === orgId && required.every((feature) => granted.includes(feature)),
  )
}

describe('wms command in-command feature guard (#7673)', () => {
  beforeAll(async () => {
    await import('../index')
    await import('@open-mercato/core/modules/wms_sales')
  })

  beforeEach(() => {
    findOneWithDecryptionMock.mockClear()
  })

  describe.each([
    ['wms.locations.delete', { id: LOCATION_ID }],
    ['wms.locations.update', { id: LOCATION_ID, code: 'A-01' }],
  ])('%s', (commandId, input) => {
    it('rejects a caller without wms.manage_locations with 403 before touching data', async () => {
      const userHasAllFeatures = grantOnly(['wms.view', 'wms.manage_zones'])
      const { ctx, resolve } = createCtx({ rbac: { userHasAllFeatures } })
      const handler = commandRegistry.get(commandId)!

      const run = handler.execute(input, ctx as never)
      await expect(run).rejects.toBeInstanceOf(CrudHttpError)
      await expect(run).rejects.toMatchObject({ status: 403 })
      expect(userHasAllFeatures).toHaveBeenCalledWith(USER, ['wms.manage_locations'], {
        tenantId: TENANT,
        organizationId: ORG,
      })
      expect(resolve).not.toHaveBeenCalledWith('em')
      expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    })

    it('rejects the undo snapshot (prepare) for a caller without the feature', async () => {
      const { ctx } = createCtx({ rbac: { userHasAllFeatures: grantOnly([]) } })
      const handler = commandRegistry.get(commandId)!
      await expect(handler.prepare!(input, ctx as never)).rejects.toMatchObject({ status: 403 })
      expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    })

    it('lets a caller holding wms.manage_locations reach the handler', async () => {
      const userHasAllFeatures = grantOnly(['wms.manage_locations'])
      const { ctx } = createCtx({ rbac: { userHasAllFeatures } })
      const handler = commandRegistry.get(commandId)!

      await expect(handler.execute(input, ctx as never)).rejects.toMatchObject({
        status: 404,
        body: { error: 'Warehouse location not found.' },
      })
      expect(findOneWithDecryptionMock).toHaveBeenCalled()
    })
  })

  it('fails closed when the actor has no user id', async () => {
    const { ctx } = createCtx({
      auth: { tenantId: TENANT, orgId: ORG },
      rbac: { userHasAllFeatures: jest.fn(async () => true) },
    })
    await expect(
      commandRegistry.get('wms.locations.delete')!.execute({ id: LOCATION_ID }, ctx as never),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('fails closed when rbacService is unavailable', async () => {
    const { ctx } = createCtx({ rbac: null })
    await expect(
      commandRegistry.get('wms.locations.delete')!.execute({ id: LOCATION_ID }, ctx as never),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('fails closed when the rbac check throws', async () => {
    const { ctx } = createCtx({
      rbac: { userHasAllFeatures: jest.fn(async () => { throw new Error('acl store down') }) },
    })
    await expect(
      commandRegistry.get('wms.locations.delete')!.execute({ id: LOCATION_ID }, ctx as never),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('treats an actor-less context as a trusted server-side dispatch', async () => {
    const userHasAllFeatures = jest.fn(async () => false)
    const { ctx } = createCtx({ auth: null, rbac: { userHasAllFeatures } })
    await expect(
      commandRegistry.get('wms.locations.delete')!.execute({ id: LOCATION_ID }, ctx as never),
    ).rejects.toMatchObject({ status: 404 })
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('accepts wms.import as an alternative grant for inventory adjustments', async () => {
    const userHasAllFeatures = grantOnly(['wms.import'])
    const { ctx } = createCtx({ rbac: { userHasAllFeatures } })
    const run = commandRegistry.get('wms.inventory.adjust')!.execute({}, ctx as never)
    await expect(run).rejects.not.toMatchObject({ status: 403 })
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, ['wms.adjust_inventory'], expect.anything())
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, ['wms.import'], expect.anything())
  })

  it.each(['wms.putaway-tasks.start', 'wms.putaway-tasks.complete'] as const)(
    '%s accepts either wms.manage_putaway or wms.adjust_inventory and denies neither before touching em',
    async (commandId) => {
      for (const granted of [['wms.manage_putaway'], ['wms.adjust_inventory']]) {
        const userHasAllFeatures = grantOnly(granted)
        const { ctx } = createCtx({ rbac: { userHasAllFeatures } })
        await expect(commandRegistry.get(commandId)!.execute({}, ctx as never)).rejects.not.toMatchObject({ status: 403 })
      }

      const denyAll = grantOnly(['wms.view'])
      const { ctx, resolve } = createCtx({ rbac: { userHasAllFeatures: denyAll } })
      await expect(commandRegistry.get(commandId)!.execute({}, ctx as never)).rejects.toMatchObject({ status: 403 })
      expect(denyAll).toHaveBeenCalledWith(USER, ['wms.manage_putaway'], { tenantId: TENANT, organizationId: ORG })
      expect(denyAll).toHaveBeenCalledWith(USER, ['wms.adjust_inventory'], { tenantId: TENANT, organizationId: ORG })
      expect(resolve).not.toHaveBeenCalledWith('em')
      expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['wms.warehouses.delete', 'wms.manage_warehouses'],
    ['wms.zones.delete', 'wms.manage_zones'],
    ['wms.inventoryProfiles.delete', 'wms.manage_inventory'],
    ['wms.lots.delete', 'wms.manage_inventory'],
    ['wms.asns.delete', 'wms.manage_asn'],
    ['wms.receiving-lines.delete', 'wms.manage_asn'],
    ['wms.asns.close', 'wms.manage_asn'],
    ['wms.asns.receive-line', 'wms.receive_inventory'],
    ['wms.inventory.reserve', 'wms.manage_reservations'],
    ['wms.inventory.release', 'wms.manage_reservations'],
    ['wms.inventory.allocate', 'wms.manage_reservations'],
    ['wms.inventory.receive', 'wms.receive_inventory'],
    ['wms.inventory.move', 'wms.adjust_inventory'],
    ['wms.inventory.cycleCount', 'wms.cycle_count'],
    ['wms.putaway-tasks.delete', 'wms.manage_putaway'],
    ['wms.putaway-tasks.assign', 'wms.manage_putaway'],
    ['wms.putaway-tasks.cancel', 'wms.manage_putaway'],
    ['wms.putaway-tasks.start', 'wms.manage_putaway'],
    ['wms.putaway-tasks.complete', 'wms.manage_putaway'],
    ['wms.sales-order.assign-warehouse', 'wms.manage_reservations'],
    ['wms.sales-order.unassign-warehouse', 'wms.manage_reservations'],
    ['wms.sales-order.re-run-reservation', 'wms.manage_reservations'],
  ])('%s requires %s', async (commandId, feature) => {
    const userHasAllFeatures = grantOnly([])
    const { ctx } = createCtx({ rbac: { userHasAllFeatures } })
    await expect(commandRegistry.get(commandId)!.execute({}, ctx as never)).rejects.toMatchObject({ status: 403 })
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, [feature], expect.anything())
  })
})

describe('wms command target-organization feature guard (#13929)', () => {
  beforeAll(async () => {
    await import('../index')
    await import('@open-mercato/core/modules/wms_sales')
  })

  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findOneWithDecryptionMock.mockResolvedValue(null)
  })

  it('requires an explicit target scope at compile time and in every WMS command registration', () => {
    // Compile-time checks: omitting the target scope argument must fail typecheck.
    const checkTypeErrors = () => {
      const dummyHandler = { id: 'wms.dummy', execute: async () => ({ ok: true }) }
      // @ts-expect-error withRequiredFeatures requires a resolveTargetScope argument
      withRequiredFeatures(dummyHandler, [['wms.manage_warehouses']])
      const dummyCtx = {} as Parameters<typeof assertCommandFeatures>[0]
      // @ts-expect-error assertCommandFeatures requires a targetScope argument
      void assertCommandFeatures(dummyCtx, [['wms.manage_warehouses']])
      const validScope: CommandFeatureScope = { tenantId: TENANT, organizationId: ORG_A }
      void assertCommandFeatures(dummyCtx, [['wms.manage_warehouses']], validScope)
    }
    expect(typeof checkTypeErrors).toBe('function')

    const commandsDir = path.resolve(__dirname, '..')
    const commandFiles = [
      'configuration.ts',
      'inventory-actions.ts',
      'asn.ts',
      'putaway.ts',
      'sales-order-assignment.ts',
    ]
    let totalRegistrations = 0
    for (const fileName of commandFiles) {
      const source = fs.readFileSync(path.join(commandsDir, fileName), 'utf8')
      let searchFrom = 0
      while (true) {
        const callIndex = source.indexOf('withRequiredFeatures(', searchFrom)
        if (callIndex === -1) break
        const argsStart = callIndex + 'withRequiredFeatures('.length
        let depth = 1
        let topLevelCommas = 0
        let cursor = argsStart
        while (cursor < source.length && depth > 0) {
          const ch = source[cursor]
          if (ch === '(' || ch === '[' || ch === '{') depth += 1
          else if (ch === ')' || ch === ']' || ch === '}') depth -= 1
          else if (ch === ',' && depth === 1) topLevelCommas += 1
          cursor += 1
        }
        const argsBody = source.slice(argsStart, cursor - 1).trim()
        // Ignore trailing comma after the 3rd argument in multiline registrations.
        const effectiveCommas = argsBody.endsWith(',') ? topLevelCommas - 1 : topLevelCommas
        expect(effectiveCommas).toBe(2)
        totalRegistrations += 1
        searchFrom = cursor
      }
    }
    expect(totalRegistrations).toBe(40)
  })

  it.each([
    ['wms.warehouses.create', 'wms.manage_warehouses'],
    ['wms.zones.create', 'wms.manage_zones'],
    ['wms.locations.create', 'wms.manage_locations'],
    ['wms.inventoryProfiles.create', 'wms.manage_inventory'],
    ['wms.lots.create', 'wms.manage_inventory'],
    ['wms.inventory.reserve', 'wms.manage_reservations'],
    ['wms.inventory.release', 'wms.manage_reservations'],
    ['wms.inventory.allocate', 'wms.manage_reservations'],
    ['wms.inventory.adjust', 'wms.adjust_inventory'],
    ['wms.inventory.receive', 'wms.receive_inventory'],
    ['wms.inventory.move', 'wms.adjust_inventory'],
    ['wms.inventory.cycleCount', 'wms.cycle_count'],
    ['wms.asns.create', 'wms.manage_asn'],
    ['wms.receiving-lines.create', 'wms.manage_asn'],
    ['wms.asns.receive-line', 'wms.receive_inventory'],
    ['wms.asns.close', 'wms.manage_asn'],
    ['wms.putaway-tasks.create', 'wms.manage_putaway'],
    ['wms.putaway-tasks.create-from-balance', 'wms.manage_putaway'],
    ['wms.putaway-tasks.assign', 'wms.manage_putaway'],
    ['wms.putaway-tasks.start', 'wms.manage_putaway'],
    ['wms.putaway-tasks.complete', 'wms.manage_putaway'],
    ['wms.putaway-tasks.cancel', 'wms.manage_putaway'],
  ] as const)(
    '%s denies input targeting org A when caller only holds %s in selected org B',
    async (commandId, feature) => {
      const userHasAllFeatures = grantOnlyInOrg(ORG_B, [feature])
      const { ctx, resolve } = createCtx({
        rbac: { userHasAllFeatures },
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_A, ORG_B],
        organizationScope: {
          tenantId: TENANT,
          selectedId: ORG_B,
          allowedIds: [ORG_A, ORG_B],
          filterIds: [ORG_A, ORG_B],
        },
      })

      await expect(
        commandRegistry.get(commandId)!.execute(
          { tenantId: TENANT, organizationId: ORG_A },
          ctx as never,
        ),
      ).rejects.toMatchObject({ status: 403 })
      expect(userHasAllFeatures).toHaveBeenCalledWith(USER, [feature], {
        tenantId: TENANT,
        organizationId: ORG_A,
      })
      expect(resolve).not.toHaveBeenCalledWith('em')
    },
  )

  it.each([
    [
      'wms.warehouses.update',
      'wms.manage_warehouses',
      { id: WAREHOUSE_ID, name: 'Renamed' },
      { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG_A, name: 'Org A WH', code: 'WHA', isActive: true, isPrimary: false, createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.warehouses.delete',
      'wms.manage_warehouses',
      { id: WAREHOUSE_ID },
      { id: WAREHOUSE_ID, tenantId: TENANT, organizationId: ORG_A, name: 'Org A WH', code: 'WHA', isActive: true, isPrimary: false, createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.zones.update',
      'wms.manage_zones',
      { id: RECORD_ID, name: 'Renamed Zone' },
      { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_A, warehouse: WAREHOUSE_ID, code: 'ZA', name: 'Zone A', priority: 1, createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.zones.delete',
      'wms.manage_zones',
      { id: RECORD_ID },
      { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_A, warehouse: WAREHOUSE_ID, code: 'ZA', name: 'Zone A', priority: 1, createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.locations.update',
      'wms.manage_locations',
      { id: LOCATION_ID, code: 'RENAMED' },
      { id: LOCATION_ID, tenantId: TENANT, organizationId: ORG_A, warehouse: WAREHOUSE_ID, code: 'LOCA', type: 'bin', isActive: true, createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.locations.delete',
      'wms.manage_locations',
      { id: LOCATION_ID },
      { id: LOCATION_ID, tenantId: TENANT, organizationId: ORG_A, warehouse: WAREHOUSE_ID, code: 'LOCA', type: 'bin', isActive: true, createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.inventoryProfiles.update',
      'wms.manage_inventory',
      { id: RECORD_ID, defaultUom: 'kg' },
      { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_A, catalogProductId: WAREHOUSE_ID, catalogVariantId: VARIANT_ID, defaultUom: 'pcs', defaultStrategy: 'fifo', reorderPoint: '0', safetyStock: '0', createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.inventoryProfiles.delete',
      'wms.manage_inventory',
      { id: RECORD_ID },
      { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_A, catalogProductId: WAREHOUSE_ID, catalogVariantId: VARIANT_ID, defaultUom: 'pcs', defaultStrategy: 'fifo', reorderPoint: '0', safetyStock: '0', createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.lots.update',
      'wms.manage_inventory',
      { id: RECORD_ID, lotNumber: 'LOT-2' },
      { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_A, catalogVariantId: VARIANT_ID, sku: 'SKU', lotNumber: 'LOT-1', status: 'available', createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.lots.delete',
      'wms.manage_inventory',
      { id: RECORD_ID },
      { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_A, catalogVariantId: VARIANT_ID, sku: 'SKU', lotNumber: 'LOT-1', status: 'available', createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.asns.update',
      'wms.manage_asn',
      { id: ASN_ID, notes: 'Changed' },
      { id: ASN_ID, tenantId: TENANT, organizationId: ORG_A, warehouse: WAREHOUSE_ID, status: 'draft', expectedAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.asns.delete',
      'wms.manage_asn',
      { id: ASN_ID },
      { id: ASN_ID, tenantId: TENANT, organizationId: ORG_A, warehouse: WAREHOUSE_ID, status: 'draft', expectedAt: new Date(), createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.receiving-lines.update',
      'wms.manage_asn',
      { id: LINE_ID, expectedQty: 5 },
      { id: LINE_ID, tenantId: TENANT, organizationId: ORG_A, asn: ASN_ID, catalogVariantId: VARIANT_ID, expectedQty: '1', receivedQty: '0', qcStatus: 'pending', createdAt: new Date(), updatedAt: new Date() },
    ],
    [
      'wms.receiving-lines.delete',
      'wms.manage_asn',
      { id: LINE_ID },
      { id: LINE_ID, tenantId: TENANT, organizationId: ORG_A, asn: ASN_ID, catalogVariantId: VARIANT_ID, expectedQty: '1', receivedQty: '0', qcStatus: 'pending', createdAt: new Date(), updatedAt: new Date() },
    ],
  ] as const)(
    '%s denies loaded org A row in both prepare and execute when caller only holds %s in org B',
    async (commandId, feature, input, loadedRow) => {
      findOneWithDecryptionMock.mockResolvedValue(loadedRow)
      const userHasAllFeatures = grantOnlyInOrg(ORG_B, [feature])
      const { ctx, em } = createCtx({
        rbac: { userHasAllFeatures },
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_A, ORG_B],
        organizationScope: {
          tenantId: TENANT,
          selectedId: ORG_B,
          allowedIds: [ORG_A, ORG_B],
          filterIds: [ORG_A, ORG_B],
        },
      })
      const handler = commandRegistry.get(commandId)!

      await expect(handler.prepare!(input as never, ctx as never)).rejects.toMatchObject({ status: 403 })
      await expect(handler.execute(input as never, ctx as never)).rejects.toMatchObject({ status: 403 })
      expect(userHasAllFeatures).toHaveBeenCalledWith(USER, [feature], {
        tenantId: TENANT,
        organizationId: ORG_A,
      })
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it('denies putaway update/delete prepare on a loaded org A task when caller only holds wms.manage_putaway in org B', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: TASK_ID,
      tenantId: TENANT,
      organizationId: ORG_A,
      warehouse: WAREHOUSE_ID,
      sourceLocationId: LOCATION_ID,
      catalogVariantId: VARIANT_ID,
      quantity: '1',
      status: 'open',
      priority: 5,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const userHasAllFeatures = grantOnlyInOrg(ORG_B, ['wms.manage_putaway'])
    const { ctx } = createCtx({
      rbac: { userHasAllFeatures },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_A, ORG_B],
      organizationScope: {
        tenantId: TENANT,
        selectedId: ORG_B,
        allowedIds: [ORG_A, ORG_B],
        filterIds: [ORG_A, ORG_B],
      },
    })

    await expect(
      commandRegistry.get('wms.putaway-tasks.update')!.prepare!({ id: TASK_ID, priority: 1 }, ctx as never),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      commandRegistry.get('wms.putaway-tasks.delete')!.prepare!({ id: TASK_ID }, ctx as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, ['wms.manage_putaway'], {
      tenantId: TENANT,
      organizationId: ORG_A,
    })
  })

  it('denies ASN receive-line and close when body names org B but loaded ASN belongs to org A', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: ASN_ID,
      tenantId: TENANT,
      organizationId: ORG_A,
      warehouse: WAREHOUSE_ID,
      status: 'draft',
      expectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const receiveRbac = grantOnlyInOrg(ORG_B, ['wms.receive_inventory'])
    const { ctx: receiveCtx, em: receiveEm } = createCtx({
      rbac: { userHasAllFeatures: receiveRbac },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_A, ORG_B],
      organizationScope: {
        tenantId: TENANT,
        selectedId: ORG_B,
        allowedIds: [ORG_A, ORG_B],
        filterIds: [ORG_A, ORG_B],
      },
    })
    await expect(
      commandRegistry.get('wms.asns.receive-line')!.execute(
        {
          tenantId: TENANT,
          organizationId: ORG_B,
          asnId: ASN_ID,
          lineId: LINE_ID,
          receivedQty: 1,
          targetReceivedQty: 1,
          qcStatus: 'failed',
          rejectionReason: 'damaged in transit',
          performedBy: USER,
        },
        receiveCtx as never,
      ),
    ).rejects.toMatchObject({ status: 403 })
    expect(receiveRbac).toHaveBeenCalledWith(USER, ['wms.receive_inventory'], {
      tenantId: TENANT,
      organizationId: ORG_A,
    })
    expect(receiveEm.flush).not.toHaveBeenCalled()

    const closeRbac = grantOnlyInOrg(ORG_B, ['wms.manage_asn'])
    const { ctx: closeCtx, em: closeEm } = createCtx({
      rbac: { userHasAllFeatures: closeRbac },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_A, ORG_B],
      organizationScope: {
        tenantId: TENANT,
        selectedId: ORG_B,
        allowedIds: [ORG_A, ORG_B],
        filterIds: [ORG_A, ORG_B],
      },
    })
    await expect(
      commandRegistry.get('wms.asns.close')!.execute(
        { tenantId: TENANT, organizationId: ORG_B, id: ASN_ID },
        closeCtx as never,
      ),
    ).rejects.toMatchObject({ status: 403 })
    expect(closeRbac).toHaveBeenCalledWith(USER, ['wms.manage_asn'], {
      tenantId: TENANT,
      organizationId: ORG_A,
    })
    expect(closeEm.flush).not.toHaveBeenCalled()
  })

  it('denies reservation allocate when descendant lookup loads an org A reservation without org A permission', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: RESERVATION_ID,
      tenantId: TENANT,
      organizationId: ORG_A,
      warehouse: WAREHOUSE_ID,
      catalogVariantId: VARIANT_ID,
      quantity: '2',
      status: 'active',
      sourceType: 'manual',
      metadata: { allocationState: 'reserved', allocatedBuckets: [] },
    })
    const userHasAllFeatures = grantOnlyInOrg(ORG_B, ['wms.manage_reservations'])
    const { ctx, em } = createCtx({
      rbac: { userHasAllFeatures },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_A, ORG_B],
      organizationScope: {
        tenantId: TENANT,
        selectedId: ORG_B,
        allowedIds: [ORG_A, ORG_B],
        filterIds: [ORG_B, ORG_A],
      },
    })

    await expect(
      commandRegistry.get('wms.inventory.allocate')!.execute(
        { tenantId: TENANT, organizationId: ORG_B, reservationId: RESERVATION_ID },
        ctx as never,
      ),
    ).rejects.toMatchObject({ status: 403 })
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, ['wms.manage_reservations'], {
      tenantId: TENANT,
      organizationId: ORG_A,
    })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('checks target-organization features via replayAuthorization before undoing configuration, ASN, and putaway commands and enforces scope in authorizeReplay', async () => {
    const cases = [
      ['wms.warehouses.update', 'wms.manage_warehouses'],
      ['wms.warehouses.delete', 'wms.manage_warehouses'],
      ['wms.asns.delete', 'wms.manage_asn'],
      ['wms.putaway-tasks.update', 'wms.manage_putaway'],
    ] as const

    for (const [commandId, feature] of cases) {
      const userHasAllFeatures = grantOnlyInOrg(ORG_B, [feature])
      const { ctx, em } = createCtx({
        rbac: { userHasAllFeatures },
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_A, ORG_B],
        organizationScope: {
          tenantId: TENANT,
          selectedId: ORG_B,
          allowedIds: [ORG_A, ORG_B],
          filterIds: [ORG_A, ORG_B],
        },
      })
      const handler = commandRegistry.get(commandId)!
      expect(typeof handler.authorizeReplay).toBe('function')
      const logEntry = {
        commandPayload: {
          undo: { before: { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_A } },
        },
      } as never

      await expect(
        enforceCommandReplayAuthorization({
          handler,
          operation: 'undo',
          ctx: ctx as never,
          logEntry,
          em,
        }),
      ).rejects.toMatchObject({ status: 403 })
      expect(userHasAllFeatures).toHaveBeenCalledWith(USER, [feature], {
        tenantId: TENANT,
        organizationId: ORG_A,
      })

      // Scope boundary is still enforced directly by authorizeReplay (without duplicating RBAC lookup)
      const outOfScopeCtx = createCtx({
        rbac: { userHasAllFeatures: grantOnly([feature]) },
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_B],
        organizationScope: {
          tenantId: TENANT,
          selectedId: ORG_B,
          allowedIds: [ORG_B],
          filterIds: [ORG_B],
        },
      })
      await expect(
        handler.authorizeReplay!({
          operation: 'undo',
          ctx: outOfScopeCtx.ctx as never,
          input: {},
          logEntry,
        }),
      ).rejects.toMatchObject({ status: 403 })
    }
  })

  it('preserves all controls on wms.warehouses.update (A selected, B-only role, employee-only role)', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: WAREHOUSE_ID,
      tenantId: TENANT,
      organizationId: ORG_A,
      name: 'Org A WH',
      code: 'WHA',
      isActive: true,
      isPrimary: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const handler = commandRegistry.get('wms.warehouses.update')!

    // Control 1: A selected -> 403 before touching em
    const control1Rbac = grantOnlyInOrg(ORG_B, ['wms.manage_warehouses'])
    const control1 = createCtx({
      rbac: { userHasAllFeatures: control1Rbac },
      selectedOrganizationId: ORG_A,
      organizationIds: [ORG_A, ORG_B],
    })
    await expect(
      handler.execute({ id: WAREHOUSE_ID, name: 'Renamed' }, control1.ctx as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(control1.resolve).not.toHaveBeenCalledWith('em')

    // Control 2: Only B role (no general access to A), B selected -> 403
    const control2Rbac = grantOnlyInOrg(ORG_B, ['wms.manage_warehouses'])
    const control2 = createCtx({
      rbac: { userHasAllFeatures: control2Rbac },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_B],
    })
    await expect(
      handler.execute({ id: WAREHOUSE_ID, name: 'Renamed' }, control2.ctx as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(control2.em.flush).not.toHaveBeenCalled()

    // Control 3: Only employee role (no wms.manage_warehouses anywhere), B selected -> 403 before touching em
    const control3Rbac = grantOnly([])
    const control3 = createCtx({
      rbac: { userHasAllFeatures: control3Rbac },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_A, ORG_B],
    })
    await expect(
      handler.execute({ id: WAREHOUSE_ID, name: 'Renamed' }, control3.ctx as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(control3.resolve).not.toHaveBeenCalledWith('em')
  })

  it('stamps declarative replayAuthorization with snapshot resolveScope and enforces both undo and redo', async () => {
    const cases = [
      ['wms.warehouses.update', [['wms.manage_warehouses']]],
      ['wms.asns.delete', [['wms.manage_asn']]],
      ['wms.putaway-tasks.update', [['wms.manage_putaway']]],
      ['wms.sales-order.assign-warehouse', [['wms.manage_reservations']]],
      ['wms.sales-order.unassign-warehouse', [['wms.manage_reservations']]],
    ] as const

    for (const [commandId, expectedFeatures] of cases) {
      const handler = commandRegistry.get(commandId)!
      expect(handler.replayAuthorization).toBeDefined()
      const policy = handler.replayAuthorization as {
        features?: readonly (readonly string[])[]
        resolveScope?: (args: {
          operation: 'undo' | 'redo'
          ctx: unknown
          logEntry: unknown
          em: unknown
        }) => Promise<{ tenantId: string | null; organizationId: string | null }> | { tenantId: string | null; organizationId: string | null }
      }
      expect(policy.features).toEqual(expectedFeatures)
      expect(typeof policy.resolveScope).toBe('function')

      const userHasAllFeaturesWithEntityManager = jest.fn(
        async (_em: unknown, _user: string, required: string[], scope: { organizationId: string | null }) =>
          scope.organizationId === ORG_B && required.every((f) => expectedFeatures[0].includes(f)),
      )
      const { ctx, em } = createCtx({
        rbac: {
          userHasAllFeatures: jest.fn(async () => true),
          userHasAllFeaturesWithEntityManager,
        } as never,
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_A, ORG_B],
        organizationScope: {
          tenantId: TENANT,
          selectedId: ORG_B,
          allowedIds: [ORG_A, ORG_B],
          filterIds: [ORG_A, ORG_B],
        },
      })

      // Snapshot target scope (after -> before) takes precedence over logEntry / selected org
      const snapshotLog = {
        tenantId: TENANT,
        organizationId: ORG_B,
        commandPayload: {
          undo: {
            before: { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_B },
            after: { id: RECORD_ID, tenantId: TENANT, organizationId: ORG_A },
          },
        },
      }
      const resolvedFromSnapshot = await policy.resolveScope!({
        operation: 'redo',
        ctx,
        logEntry: snapshotLog,
        em,
      })
      expect(resolvedFromSnapshot).toEqual({ tenantId: TENANT, organizationId: ORG_A })

      // Never substitutes ctx.selectedOrganizationId when log & snapshots have null organizationId
      const nullOrgScope = await policy.resolveScope!({
        operation: 'undo',
        ctx,
        logEntry: { tenantId: TENANT, organizationId: null },
        em,
      })
      expect(nullOrgScope).toEqual({ tenantId: TENANT, organizationId: null })

      // M17: Never substitutes ctx.auth.tenantId when logEntry.tenantId is explicitly null
      const nullTenantScope = await policy.resolveScope!({
        operation: 'undo',
        ctx,
        logEntry: { tenantId: null, organizationId: null },
        em,
      })
      expect(nullTenantScope).toEqual({ tenantId: null, organizationId: null })

      // Both undo and redo evaluate and enforce via transactional RBAC in ORG_A (ignoring cached userHasAllFeatures=true)
      for (const operation of ['undo', 'redo'] as const) {
        const evalResult = await evaluateCommandReplayAuthorization({
          handler: { id: handler.id, replayAuthorization: handler.replayAuthorization },
          operation,
          logEntry: snapshotLog as never,
          ctx: ctx as never,
          em,
        })
        expect(evalResult.allowed).toBe(false)
        expect(evalResult.resolvedScope?.organizationId).toBe(ORG_A)

        await expect(
          enforceCommandReplayAuthorization({
            handler: { id: handler.id, replayAuthorization: handler.replayAuthorization },
            operation,
            logEntry: snapshotLog as never,
            ctx: ctx as never,
            em,
          }),
        ).rejects.toMatchObject({ status: 403 })
      }

      expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
        em,
        USER,
        [expectedFeatures[0][0]],
        { tenantId: TENANT, organizationId: ORG_A },
      )
    }
  })
})
