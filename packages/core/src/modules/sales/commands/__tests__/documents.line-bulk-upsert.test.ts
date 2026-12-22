/** @jest-environment node */

/**
 * Bulk order-line writes (`sales.orders.lines.upsert_many`).
 *
 * The per-line command reloads the order aggregate, recalculates the document
 * and flushes once per line, so an integration mirroring an ERP into sales
 * orders pays O(N²) row reads to write N lines. The bulk command loads the
 * aggregate once and must land on the same end state N sequential per-line
 * upserts would land on — that equivalence is what lets a caller swap one for
 * the other.
 *
 * The batch also owns two transaction boundaries the per-line command never
 * had to state: totals are published only after the write commits, and
 * reverting a batch restores the order graph inside one transaction.
 */

import { randomUUID } from 'crypto'
import { createContainer, asValue, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { setRecordCustomFields } from '@open-mercato/core/modules/entities/lib/helpers'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  SalesOrder,
  SalesOrderLine,
  SalesQuote,
  SalesShipment,
  SalesShipmentItem,
} from '../../data/entities'
import {
  catalogServiceQueries,
  catalogServiceRow,
  matchCatalogServices,
  type CatalogServiceRow,
} from './catalogServiceFixture'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn(),
  deriveResourceFromCommandId: jest.fn(() => 'sales.order'),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(
    async (em: TestEntityManager, entityClass: unknown, where: TestWhere) => {
      const { order } = em.world
      if (entityClass !== SalesOrder && entityClass !== SalesQuote) return null
      return order.id === where.id && order.deletedAt === null ? order : null
    },
  ),
  findWithDecryption: jest.fn(
    async (em: TestEntityManager, entityClass: unknown, where: TestWhere) => {
      const world = em.world
      if (readEntityName(entityClass) === 'SalesOrderLine' || readEntityName(entityClass) === 'SalesQuoteLine') {
        return [...world.lines].sort((left, right) => left.lineNumber - right.lineNumber)
      }
      if (entityClass === SalesShipment) {
        return world.shipments.filter((shipment) => shipment.deletedAt === null)
      }
      if (entityClass === SalesShipmentItem) {
        const shipmentIds = readIdList(where.shipment)
        return world.shipmentItems.filter((item) => shipmentIds.includes(item.shipment.id))
      }
      if (readEntityName(entityClass) === 'CatalogService') {
        return matchCatalogServices(world.services, where)
      }
      return []
    },
  ),
}))

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const OTHER_TENANT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ORDER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const MISSING_ORDER_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const STATUS_ENTRY_ID = '11111111-1111-4111-8111-111111111111'
const SERVICE_ID = '77777777-7777-4777-8777-777777777777'
const SECOND_SERVICE_ID = '99999999-9999-4999-8999-999999999999'
const UNKNOWN_SERVICE_ID = '88888888-8888-4888-8888-888888888888'
const SERVICE_NOT_FOUND = 'references a service that does not exist in this organization'

const TOTALS_EVENT = 'sales.document.totals.calculated'

type TestWhere = Record<string, unknown>
type TestLockQuery = {
  select: (column: string) => TestLockQuery
  where: (column: string, operator: string, value: unknown) => TestLockQuery
  forNoKeyUpdate: () => TestLockQuery
  executeTakeFirst: () => Promise<{ id: string } | undefined>
}

/** `{ $in: [...] }` or a bare id, as the command's queries spell them. */
function readIdList(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (value && typeof value === 'object' && '$in' in value) {
    const candidates = (value as { $in: unknown }).$in
    if (Array.isArray(candidates)) {
      return candidates.filter((entry): entry is string => typeof entry === 'string')
    }
  }
  return []
}

/**
 * The persisted columns this suite reads back. The index signature is what
 * lets the command `Object.assign` its own payload onto a row without the
 * double having to restate every column of `SalesOrderLine`.
 */
type TestLine = {
  id: string
  lineNumber: number
  name: string | null
  statusEntryId: string | null
  quantity: string
  unitPriceNet: string
  unitPriceGross: string
  taxRate: string
  taxAmount: string | null
  totalNetAmount: string | null
  totalGrossAmount: string | null
  [column: string]: unknown
}

type TestOrder = {
  id: string
  organizationId: string
  tenantId: string
  deletedAt: Date | null
  currencyCode: string
  status: string | null
  fulfillmentStatus: string | null
  lineItemCount?: number
  [column: string]: unknown
}

type TestShipment = { id: string; deletedAt: Date | null }
type TestShipmentItem = {
  id: string
  shipment: { id: string }
  orderLine: string
  quantity: string
}

type World = {
  order: TestOrder
  lines: TestLine[]
  adjustments: unknown[]
  shipments: TestShipment[]
  shipmentItems: TestShipmentItem[]
  services: CatalogServiceRow[]
}

function makeOrder(overrides: Partial<TestOrder> = {}): TestOrder {
  return {
    id: ORDER_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    deletedAt: null,
    currencyCode: 'USD',
    status: 'draft',
    fulfillmentStatus: null,
    customerEntityId: null,
    shippingMethodSnapshot: null,
    paymentMethodSnapshot: null,
    shippingMethodId: null,
    paymentMethodId: null,
    shippingMethodCode: null,
    paymentMethodCode: null,
    paidTotalAmount: '0',
    refundedTotalAmount: '0',
    updatedAt: new Date('2026-07-08T09:21:29.000Z'),
    ...overrides,
  }
}

function makeLine(index: number, overrides: Partial<TestLine> = {}): TestLine {
  const quantity = 1
  const unitPriceNet = 100 * index
  const unitPriceGross = 123 * index
  return {
    id: `00000000-0000-4000-8000-00000000000${index}`,
    lineNumber: index,
    kind: 'product',
    statusEntryId: null,
    status: null,
    productId: null,
    productVariantId: null,
    catalogSnapshot: null,
    promotionSnapshot: null,
    name: `Line ${index}`,
    description: null,
    comment: null,
    quantity: String(quantity),
    quantityUnit: null,
    normalizedQuantity: String(quantity),
    normalizedUnit: null,
    uomSnapshot: null,
    currencyCode: 'USD',
    unitPriceNet: String(unitPriceNet),
    unitPriceGross: String(unitPriceGross),
    discountAmount: '0',
    discountPercent: '0',
    taxRate: '23',
    taxAmount: String(unitPriceGross - unitPriceNet),
    totalNetAmount: String(unitPriceNet),
    totalGrossAmount: String(unitPriceGross),
    configuration: null,
    promotionCode: null,
    metadata: null,
    customFieldSetId: null,
    updatedAt: new Date('2026-07-08T09:21:29.000Z'),
    ...overrides,
  }
}

function makeWorld(lineCount: number, orderOverrides: Partial<TestOrder> = {}): World {
  return {
    order: makeOrder(orderOverrides),
    lines: Array.from({ length: lineCount }, (_, index) => makeLine(index + 1)),
    adjustments: [],
    shipments: [],
    shipmentItems: [],
    services: [],
  }
}

type TestEntityManager = {
  world: World
  findCounts: Record<string, number>
  /** Ordered record of the calls whose relative order this suite asserts on. */
  trace: string[]
  fork(): TestEntityManager
  begin: jest.Mock
  commit: jest.Mock
  rollback: jest.Mock
  clear: jest.Mock
  find: jest.Mock
  findOne: jest.Mock
  count: jest.Mock
  create: jest.Mock
  persist: jest.Mock
  remove: jest.Mock
  flush: jest.Mock
  nativeDelete: jest.Mock
  getUnitOfWork: () => { unsetIdentity: jest.Mock }
  getReference: jest.Mock
  getConnection: () => { execute: jest.Mock }
  getKysely: () => { selectFrom: (table: string) => TestLockQuery }
}

function makeEm(world: World, trace: string[] = []): TestEntityManager {
  const findCounts: Record<string, number> = {}
  const unsetIdentity = jest.fn()
  const em: TestEntityManager = {
    world,
    findCounts,
    trace,
    fork() {
      return em
    },
    begin: jest.fn(async () => {
      trace.push('begin')
    }),
    commit: jest.fn(async () => {
      trace.push('commit')
    }),
    rollback: jest.fn(async () => {
      trace.push('rollback')
    }),
    clear: jest.fn(),
    find: jest.fn(async (entityClass: unknown, where: TestWhere) => {
      const entityName = readEntityName(entityClass)
      findCounts[entityName] = (findCounts[entityName] ?? 0) + 1
      if (entityName === 'SalesOrderLine' || entityName === 'SalesQuoteLine') {
        return [...world.lines].sort((left, right) => left.lineNumber - right.lineNumber)
      }
      if (entityName === 'SalesOrderAdjustment' || entityName === 'SalesQuoteAdjustment') return world.adjustments
      if (entityName === 'SalesShipmentItem') {
        const orderLineIds = readIdList(where?.orderLine)
        return world.shipmentItems.filter((item) => orderLineIds.includes(item.orderLine))
      }
      return []
    }),
    findOne: jest.fn(async () => null),
    count: jest.fn(async () => 0),
    create: jest.fn((_entityClass: unknown, data: TestWhere): TestLine => {
      const id = typeof data.id === 'string' ? data.id : randomUUID()
      return { ...(data as Partial<TestLine>), id } as TestLine
    }),
    persist: jest.fn((entity: TestLine) => {
      if (!world.lines.includes(entity)) world.lines.push(entity)
    }),
    remove: jest.fn((entity: TestLine) => {
      const index = world.lines.indexOf(entity)
      if (index !== -1) world.lines.splice(index, 1)
    }),
    flush: jest.fn(async () => {
      trace.push('flush')
    }),
    nativeDelete: jest.fn(async (entityClass: unknown) => {
      trace.push(`nativeDelete:${readEntityName(entityClass)}`)
      return 0
    }),
    getUnitOfWork: () => ({ unsetIdentity }),
    getReference: jest.fn((_entityClass: unknown, id: string) => ({ id })),
    getConnection: () => ({ execute: jest.fn(async () => [{ value: 1 }]) }),
    getKysely: () => ({
      selectFrom: () => {
        const columns: Record<string, unknown> = { id: world.order.id, tenant_id: world.order.tenantId, organization_id: world.order.organizationId, deleted_at: world.order.deletedAt }
        let matches = true
        const query: TestLockQuery = {
          select: () => query,
          where: (column, _operator, value) => { matches = matches && columns[column] === value; return query },
          forNoKeyUpdate: () => { trace.push('order-lock'); return query },
          executeTakeFirst: async () => matches ? { id: world.order.id } : undefined,
        }
        return query
      },
    }),
  }
  return em
}

function readEntityName(entityClass: unknown): string {
  if (typeof entityClass === 'function') return entityClass.name
  return ''
}

type CalcLine = {
  quantity?: number | string | null
  unitPriceNet?: number | string | null
  unitPriceGross?: number | string | null
}

function calculateDocumentTotals(input: { lines: CalcLine[] }) {
  const lines = input.lines.map((line) => {
    const quantity = Number(line.quantity ?? 0)
    const netAmount = quantity * Number(line.unitPriceNet ?? 0)
    const grossAmount = quantity * Number(line.unitPriceGross ?? 0)
    return { line, netAmount, grossAmount, taxAmount: grossAmount - netAmount, discountAmount: 0 }
  })
  const subtotalNetAmount = lines.reduce((sum, line) => sum + line.netAmount, 0)
  const subtotalGrossAmount = lines.reduce((sum, line) => sum + line.grossAmount, 0)
  return {
    totals: {
      subtotalNetAmount,
      subtotalGrossAmount,
      discountTotalAmount: 0,
      taxTotalAmount: subtotalGrossAmount - subtotalNetAmount,
      shippingNetAmount: 0,
      shippingGrossAmount: 0,
      surchargeTotalAmount: 0,
      grandTotalNetAmount: subtotalNetAmount,
      grandTotalGrossAmount: subtotalGrossAmount,
      paidTotalAmount: 0,
      refundedTotalAmount: 0,
      outstandingAmount: subtotalGrossAmount,
    },
    lines,
  }
}

type Harness = {
  em: TestEntityManager
  ctx: unknown
  emitEvent: jest.Mock
  trace: string[]
}

function makeHarness(
  world: World,
  tenantId: string = TENANT_ID,
  expectedUpdatedAt?: string,
): Harness {
  const trace: string[] = []
  const em = makeEm(world, trace)
  const emitEvent = jest.fn(async (eventId: string) => {
    trace.push(`emit:${eventId}`)
  })
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(em),
    eventBus: asValue({ emitEvent }),
    dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
    salesCalculationService: asValue({
      calculateDocumentTotals: jest.fn(async (input: { lines: CalcLine[] }) =>
        calculateDocumentTotals(input),
      ),
    }),
  })
  const ctx = {
    container,
    auth: { tenantId, orgId: ORG_ID, sub: 'user-1' },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: new Request('https://example.test/api/sales/order-lines', {
      method: 'POST',
      headers: expectedUpdatedAt
        ? { [OPTIMISTIC_LOCK_HEADER_NAME]: expectedUpdatedAt }
        : undefined,
    }),
  }
  return { em, ctx, emitEvent, trace }
}

function newLineBody(index: number, overrides: TestWhere = {}): TestWhere {
  return {
    kind: 'product',
    name: `Added ${index}`,
    currencyCode: 'USD',
    quantity: index,
    unitPriceNet: 10 * index,
    unitPriceGross: 12 * index,
    taxRate: 20,
    ...overrides,
  }
}

function bulkHandler() {
  const handler = commandRegistry.get('sales.orders.lines.upsert_many')
  if (!handler) throw new Error('[internal] bulk order-line command is not registered')
  return handler
}

type BulkResult = { orderId: string; lineIds: string[] }

async function runBulk(
  world: World,
  body: TestWhere,
  tenantId: string = TENANT_ID,
  expectedUpdatedAt?: string,
  orderChanges?: TestWhere,
) {
  const harness = makeHarness(world, tenantId, expectedUpdatedAt)
  let caught: unknown
  let result: BulkResult | undefined
  try {
    result = (await bulkHandler().execute(
      { orderChanges, body: { organizationId: ORG_ID, tenantId: TENANT_ID, orderId: ORDER_ID, ...body } } as never,
      harness.ctx as never,
    )) as BulkResult
  } catch (err) {
    caught = err
  }
  return { ...harness, caught, result }
}

async function runSingle(world: World, body: TestWhere) {
  const harness = makeHarness(world)
  const handler = commandRegistry.get('sales.orders.lines.upsert')
  if (!handler) throw new Error('[internal] per-line order-line command is not registered')
  return (await handler.execute(
    { body: { organizationId: ORG_ID, tenantId: TENANT_ID, orderId: ORDER_ID, ...body } } as never,
    harness.ctx as never,
  )) as { orderId: string; lineId: string }
}

const projectLine = (line: TestLine) => ({
  lineNumber: line.lineNumber,
  name: line.name,
  quantity: line.quantity,
  unitPriceNet: line.unitPriceNet,
  unitPriceGross: line.unitPriceGross,
  taxRate: line.taxRate,
  taxAmount: line.taxAmount,
  totalNetAmount: line.totalNetAmount,
  totalGrossAmount: line.totalGrossAmount,
})

const projectOrder = (order: TestOrder) => ({
  lineItemCount: order.lineItemCount,
  subtotalNetAmount: order.subtotalNetAmount,
  subtotalGrossAmount: order.subtotalGrossAmount,
  taxTotalAmount: order.taxTotalAmount,
  grandTotalNetAmount: order.grandTotalNetAmount,
  grandTotalGrossAmount: order.grandTotalGrossAmount,
})

const orderedLines = (world: World) =>
  [...world.lines].sort((left, right) => left.lineNumber - right.lineNumber)

const lineNames = (world: World) => orderedLines(world).map((line) => line.name)

function reference(amount: string) {
  return { amount, currencyCode: 'USD', currencyDecimalPlaces: 2 }
}

const conflictMessage = (caught: unknown): string =>
  isCrudHttpError(caught) ? String((caught as CrudHttpError).body?.error ?? '') : ''

describe('sales.orders.lines.upsert_many', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  beforeEach(() => {
    jest.mocked(setRecordCustomFields).mockClear()
  })

  it.each(['single', 'quote', 'batch'] as const)('replays %s creation with original ids and all six frozen snapshot values', async (mode) => {
    const world = makeWorld(1)
    const documentKey = mode === 'quote' ? 'quote' : 'order'
    const before = { [documentKey]: { ...world.order }, lines: world.lines.map((line) => ({ ...line })) }
    const body = { organizationId: ORG_ID, tenantId: TENANT_ID, [mode === 'quote' ? 'quoteId' : 'orderId']: ORDER_ID }
    const handler = mode === 'batch' ? bulkHandler() : commandRegistry.get(mode === 'quote' ? 'sales.quotes.lines.upsert' : 'sales.orders.lines.upsert')!
    const batchLines = [newLineBody(1, { lineNumber: 3 }), newLineBody(2, { lineNumber: 2 })]
    const created = mode === 'batch'
      ? (await runBulk(world, { lines: batchLines })).result?.lineIds
      : [(await handler.execute({ body: { ...body, ...newLineBody(1) } }, makeHarness(world).ctx as never) as { lineId: string }).lineId]
    expect(created).toBeDefined()
    const frozen = {
      omnibusReferenceNet: reference('100000000000000.123456789'),
      omnibusReferenceGross: reference('123000000000000.123456789'),
      omnibusPromotionAnchorAt: '2026-05-01T00:00:00.000Z',
      omnibusApplicabilityReason: 'announced_promotion',
      isPersonalized: true,
      personalizationReason: 'user_specific_price',
    }
    for (const line of world.lines.filter((line) => created?.includes(line.id))) Object.assign(line, frozen)
    const after = { [documentKey]: { ...world.order }, lines: world.lines.map((line) => ({ ...line })) }
    world.lines = world.lines.filter((line) => !created?.includes(line.id))
    const harness = makeHarness(world)
    const input = { body: { ...body, ...(mode === 'batch' ? { lines: batchLines } : newLineBody(1)) } }
    const log = await handler.buildLog!({ input, ctx: harness.ctx, result: { ...body, lineId: created?.[0], lineIds: created }, snapshots: { before, after } } as never)
    const replayed = await handler.redo!({ input, ctx: harness.ctx, logEntry: {
      commandPayload: log?.payload,
      snapshotBefore: log?.snapshotBefore,
      snapshotAfter: log?.snapshotAfter,
    } } as never) as { lineIds?: string[] }
    if (mode === 'batch') expect(replayed.lineIds).toEqual(created)
    for (const id of created ?? []) {
      expect(world.lines.find((line) => line.id === id)).toMatchObject({ ...frozen, omnibusPromotionAnchorAt: new Date(frozen.omnibusPromotionAnchorAt) })
    }
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })

  it('rejects a foreign line in a batch without persisting or publishing totals', async () => {
    const world = makeWorld(1)
    const harness = makeHarness(world)
    const currencyCode = world.order.currencyCode
    await expect(bulkHandler().execute({ body: {
      organizationId: ORG_ID, tenantId: TENANT_ID, orderId: ORDER_ID,
      lines: [newLineBody(1, { currencyCode: 'PLN' })],
    } } as never, harness.ctx as never)).rejects.toMatchObject({ status: 400 })
    expect(world.order.currencyCode).toBe(currencyCode)
    expect(harness.em.commit).not.toHaveBeenCalled()
    expect(harness.emitEvent).not.toHaveBeenCalled()
  })

  it.each(['order', 'quote'] as const)('preserves explicit document currency on %s creation redo', async (kind) => {
    const world = makeWorld(0)
    world.order.currencyCode = 'EUR'
    const body = { organizationId: ORG_ID, tenantId: TENANT_ID, [kind === 'order' ? 'orderId' : 'quoteId']: ORDER_ID,
      ...newLineBody(1, { currencyCode: 'EUR' }) }
    const input = { body }
    const handler = commandRegistry.get(`sales.${kind}s.lines.upsert`)!
    const before = { [kind]: { ...world.order }, lines: [] }
    const { ctx } = makeHarness(world)
    const result = await handler.execute(input, ctx as never)
    expect(world.order.currencyCode).toBe('EUR')
    const after = { [kind]: { ...world.order }, lines: world.lines.map((line) => ({ ...line })) }
    const log = await handler.buildLog!({ input, ctx, result, snapshots: { before, after } } as never)
    Object.assign(world.order, before[kind])
    world.lines = []
    await handler.redo!({ input, ctx, logEntry: {
      commandPayload: log?.payload,
      snapshotBefore: log?.snapshotBefore,
      snapshotAfter: log?.snapshotAfter,
    } } as never)
    expect(world.order.currencyCode).toBe('EUR')
    expect(world.lines.map((line) => line.id)).toEqual(after.lines.map((line) => line.id))
  })

  describe.each([true, false])('bulk replay with logged result IDs: %s', (hasResultIds) => {
    it.each([
      { lineCount: 1, firstPosition: 1, mixed: false, expected: ['New B', 'New A', 'Line 1'] },
      { lineCount: 2, firstPosition: 2, mixed: false, expected: ['New B', 'Line 1', 'New A', 'Line 2'] },
      { lineCount: 4, firstPosition: 2, mixed: true, expected: ['New B', 'Moved', 'Edited', 'New A', 'Line 3'] },
    ])('preserves input placement at $firstPosition with $lineCount initial lines (mixed: $mixed)', async ({ lineCount, firstPosition, mixed, expected }) => {
      const world = makeWorld(lineCount)
      const before = { order: { ...world.order }, lines: world.lines.map((line) => ({ ...line })) }
      const lines = [
        newLineBody(1, { name: 'New A', lineNumber: firstPosition }),
        ...(mixed ? [{ id: world.lines[3].id, currencyCode: 'USD', quantity: 1, name: 'Moved', lineNumber: 1 }] : []),
        newLineBody(2, { name: 'New B', lineNumber: 1 }),
        ...(mixed ? [{ id: world.lines[0].id, currencyCode: 'USD', quantity: 2, name: 'Edited' }] : []),
      ]
      const body = { lines, ...(mixed ? { deleteIds: [world.lines[1].id] } : {}) }
      const original = await runBulk(world, body)
      expect(original.caught).toBeUndefined()
      expect(lineNames(world)).toEqual(expected)
      expect(original.result?.lineIds.map((id) => world.lines.find((line) => line.id === id)?.name))
        .toEqual(mixed ? ['New A', 'Moved', 'New B', 'Edited'] : ['New A', 'New B'])
      const frozen = (line: TestLine) => ({
        omnibusReferenceNet: line.omnibusReferenceNet,
        omnibusReferenceGross: line.omnibusReferenceGross,
        omnibusPromotionAnchorAt: line.omnibusPromotionAnchorAt,
        omnibusApplicabilityReason: line.omnibusApplicabilityReason,
        isPersonalized: line.isPersonalized,
        personalizationReason: line.personalizationReason,
      })
      for (const line of world.lines.filter((line) => !before.lines.some((previous) => previous.id === line.id))) {
        Object.assign(line, line.name === 'New A' ? {
          omnibusReferenceNet: reference('100000000000000.1234567890123456789'),
          omnibusReferenceGross: reference('123000000000000.1234567890123456789'),
          omnibusPromotionAnchorAt: new Date('2026-05-01T00:00:00.000Z'),
          omnibusApplicabilityReason: 'announced_promotion',
          isPersonalized: true,
          personalizationReason: 'user_specific_price',
        } : {
          omnibusReferenceNet: null,
          omnibusReferenceGross: null,
          omnibusPromotionAnchorAt: null,
          omnibusApplicabilityReason: null,
          isPersonalized: false,
          personalizationReason: null,
        })
      }
      const after = { order: { ...world.order }, lines: orderedLines(world).map((line) => ({ ...line })) }
      const input = { body: { organizationId: ORG_ID, tenantId: TENANT_ID, orderId: ORDER_ID, ...body } }
      const originalInput = structuredClone(input)
      const harness = makeHarness(world)
      const log = await bulkHandler().buildLog!({ input, ctx: harness.ctx, result: original.result, snapshots: { before, after } } as never)
      const payload = log?.payload as { undo: { lineIds?: string[] } }
      if (!hasResultIds) delete payload.undo.lineIds
      world.lines = before.lines.map((line) => ({ ...line }))
      Object.assign(world.order, before.order)
      await bulkHandler().prepare!(input, harness.ctx as never)

      const replayed = await bulkHandler().redo!({ input, ctx: harness.ctx, logEntry: { commandPayload: payload } } as never) as BulkResult

      expect(lineNames(world)).toEqual(expected)
      expect(replayed.lineIds).toEqual(original.result?.lineIds)
      expect(orderedLines(world).map((line) => ({ id: line.id, ...projectLine(line) })))
        .toEqual(after.lines.map((line) => ({ id: line.id, ...projectLine(line) })))
      for (const line of after.lines.filter((line) => !before.lines.some((previous) => previous.id === line.id))) {
        expect(frozen(world.lines.find((current) => current.id === line.id)!)).toEqual(frozen(line))
      }
      expect(input).toEqual(originalInput)
      expect(harness.em.clear).toHaveBeenCalledTimes(1)
      const replayAfter = await bulkHandler().captureAfter!(input, replayed, harness.ctx as never)
      const replayLog = await bulkHandler().buildLog!({ input, ctx: harness.ctx, result: replayed, snapshots: { after: replayAfter } } as never)
      const replayPayload = replayLog?.payload as { undo: { before: { lines: TestLine[] }; after: { lines: TestLine[] } } }
      expect(replayPayload.undo.before.lines.map((line) => line.id)).toEqual(before.lines.map((line) => line.id))
      expect(replayPayload.undo.after.lines.map((line) => line.id)).toEqual(after.lines.map((line) => line.id))
      expect(harness.em.commit).toHaveBeenCalledTimes(1)
      expect(harness.trace.indexOf(`emit:${TOTALS_EVENT}`)).toBeGreaterThan(harness.trace.lastIndexOf('commit'))
    })
  })

  it('does not accept frozen replay snapshots from a request body', async () => {
    const world = makeWorld(1)
    const supplied = {
      omnibusReferenceNet: reference('100000000000000.1234567890123456789'),
      omnibusReferenceGross: reference('123000000000000.1234567890123456789'),
      omnibusPromotionAnchorAt: '2026-05-01T00:00:00.000Z',
      omnibusApplicabilityReason: 'announced_promotion',
      isPersonalized: true,
      personalizationReason: 'user_specific_price',
    }
    const { caught, result } = await runBulk(world, { lines: [newLineBody(1, supplied)] })
    expect(caught).toBeUndefined()
    const created = world.lines.find((line) => line.id === result?.lineIds[0])!
    for (const key of Object.keys(supplied)) expect(created[key] ?? null).toBeNull()
  })

  it('reaches the same line set and totals as the equivalent sequence of single upserts', async () => {
    const added = [newLineBody(1), newLineBody(2), newLineBody(3)]

    const sequentialWorld = makeWorld(1)
    for (const line of added) {
      await runSingle(sequentialWorld, line)
    }

    const bulkWorld = makeWorld(1)
    const { caught, result } = await runBulk(bulkWorld, { lines: added })

    expect(caught).toBeUndefined()
    expect(result?.lineIds).toHaveLength(3)
    expect(orderedLines(bulkWorld).map(projectLine)).toEqual(
      orderedLines(sequentialWorld).map(projectLine),
    )
    expect(projectOrder(bulkWorld.order)).toEqual(projectOrder(sequentialWorld.order))
    expect(bulkWorld.order.lineItemCount).toBe(4)
  })

  it('requires restated header totals for an external batch before writing anything', async () => {
    const world = makeWorld(1)
    world.order.totalsMode = 'external'
    const before = orderedLines(world).map(projectLine)
    const result = await runBulk(world, { lines: [newLineBody(1)] })
    expect(result.caught).toMatchObject({ status: 400 })
    expect(orderedLines(world).map(projectLine)).toEqual(before)
    expect(result.em.flush).not.toHaveBeenCalled()
  })

  it('rejects mixed line modes without persisting a partial batch', async () => {
    const world = makeWorld(1)
    const result = await runBulk(world, { lines: [newLineBody(1, { amountsMode: 'external' })] })
    expect(result.caught).toMatchObject({ status: 400 })
    expect(world.lines).toHaveLength(1)
    expect(result.em.flush).not.toHaveBeenCalled()
  })

  it('persists custom fields and fieldset selection for each supplied line', async () => {
    const world = makeWorld(1)
    const customFieldSetId = '77777777-7777-4777-8777-777777777777'
    const customFields = { warehouseZone: 'A-17', fragile: true }

    const { caught, result } = await runBulk(world, {
      lines: [newLineBody(1, { customFieldSetId, customFields })],
    })

    expect(caught).toBeUndefined()
    const created = world.lines.find((line) => line.id === result?.lineIds[0])
    expect(created?.customFieldSetId).toBe(customFieldSetId)
    expect(setRecordCustomFields).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        recordId: result?.lineIds[0],
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        values: customFields,
      }),
    )
  })

  it('rejects a stale parent-order version and accepts the current one', async () => {
    const staleWorld = makeWorld(1)
    const before = orderedLines(staleWorld).map(projectLine)
    const stale = await runBulk(
      staleWorld,
      { lines: [newLineBody(1)] },
      TENANT_ID,
      '2026-07-08T09:21:28.000Z',
    )

    expect(stale.caught).toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: OPTIMISTIC_LOCK_CONFLICT_CODE }),
    })
    expect(orderedLines(staleWorld).map(projectLine)).toEqual(before)
    expect(stale.em.flush).not.toHaveBeenCalled()

    const freshWorld = makeWorld(1)
    const fresh = await runBulk(
      freshWorld,
      { lines: [newLineBody(1)] },
      TENANT_ID,
      freshWorld.order.updatedAt instanceof Date
        ? freshWorld.order.updatedAt.toISOString()
        : String(freshWorld.order.updatedAt),
    )

    expect(fresh.caught).toBeUndefined()
    expect(fresh.result?.lineIds).toHaveLength(1)
  })

  it('loads the order lines once for the whole batch instead of once per line', async () => {
    const bulkWorld = makeWorld(1)
    const { em } = await runBulk(bulkWorld, {
      lines: [newLineBody(1), newLineBody(2), newLineBody(3), newLineBody(4)],
    })
    expect(em.findCounts.SalesOrderLine).toBe(1)
  })

  it.each([false, true])('commits header and line changes together (invalid second line %s)', async (invalid) => {
    const world = makeWorld(2)
    const expectedDeliveryAt = new Date('2027-01-03T00:00:00Z')
    const { caught, em } = await runBulk(world, {
      lines: [
        { id: world.lines[0].id, quantity: 5, currencyCode: 'USD' },
        { id: invalid ? '5f0c6a3e-9d2b-4c1e-8a7f-2b3c4d5e6f70' : world.lines[1].id, quantity: 3, currencyCode: 'USD' },
      ],
    }, TENANT_ID, undefined, { noteAdditions: ['New instructions'], expectedDeliveryAt })
    if (invalid) {
      expect(caught).toMatchObject({ status: 404 })
      expect(em.flush).not.toHaveBeenCalled()
      expect(world.order).not.toMatchObject({ comments: 'New instructions' })
    } else {
      expect(caught).toBeUndefined()
      expect(world.order).toMatchObject({ comments: 'New instructions', expectedDeliveryAt })
    }
  })

  it.each([false, true])('applies named Inbox lines through the registry (second line shipped: %s)', async (shipped) => {
    const { inboxActions } = await import('../../inbox-actions')
    const definition = inboxActions.find((item) => item.type === 'update_order')
    if (!definition) throw new Error('Missing Inbox order update handler')
    const world = makeWorld(2)
    if (shipped) {
      world.shipments.push({ id: 'shipment-1', deletedAt: null })
      world.shipmentItems.push({
        id: 'shipment-item-1', shipment: { id: 'shipment-1' }, orderLine: world.lines[1].id, quantity: '1',
      })
    }
    const { em, ctx } = makeHarness(world)
    const container = createContainer()
    container.register({
      SalesOrder: asValue(SalesOrder),
      SalesOrderLine: asValue(SalesOrderLine),
      commandBus: asValue({
        async execute(id: string, { input }: { input: unknown }) {
          const handler = commandRegistry.get(id)
          if (!handler) throw new Error('Unregistered Sales command')
          return { result: await handler.execute(input as never, ctx as never) }
        },
      }),
    })
    const result = definition.execute({
      id: 'inbox-1', proposalId: 'proposal-1',
      payload: {
        orderId: ORDER_ID, noteAdditions: ['Buyer change'],
        quantityChanges: [
          { lineItemName: 'Line 1', newQuantity: '4' },
          { lineItemName: 'Line 2', newQuantity: shipped ? '0' : '5' },
        ],
      },
    }, {
      tenantId: TENANT_ID, organizationId: ORG_ID, userId: 'user-1', container, em,
      executeCommand: jest.fn(), resolveEntityClass: () => null,
    })
    if (shipped) {
      await expect(result).rejects.toMatchObject({ status: 409 })
      expect(em.flush).not.toHaveBeenCalled()
      expect(world.order.comments).toBeUndefined()
      expect(world.lines.map((line) => Number(line.quantity))).toEqual([1, 1])
    } else {
      await expect(result).resolves.toMatchObject({ createdEntityId: ORDER_ID })
      expect(world.order.comments).toBe('Buyer change')
      expect(world.lines.map((line) => Number(line.quantity))).toEqual([4, 5])
    }
  })

  it('updates a line by id and appends an id-less line in the same call', async () => {
    const world = makeWorld(2)
    const existingId = world.lines[0].id
    const { caught, result } = await runBulk(world, {
      lines: [
        { id: existingId, ...newLineBody(5, { name: 'Renamed' }) },
        newLineBody(6, { name: 'Appended' }),
      ],
    })

    expect(caught).toBeUndefined()
    expect(result?.lineIds?.[0]).toBe(existingId)
    expect(lineNames(world)).toEqual(['Renamed', 'Line 2', 'Appended'])
    expect(world.lines.find((line) => line.id === existingId)?.name).toBe('Renamed')
  })

  it('refuses an entry whose id is not a line of this order instead of creating it', async () => {
    const world = makeWorld(2)
    const { caught, em } = await runBulk(world, {
      lines: [{ id: '5f0c6a3e-9d2b-4c1e-8a7f-2b3c4d5e6f70', ...newLineBody(5, { name: 'Stale' }) }],
    })

    expect(caught).toMatchObject({ status: 404 })
    expect(em.flush).not.toHaveBeenCalled()
    expect(lineNames(world)).toEqual(['Line 1', 'Line 2'])
  })

  it('deletes the listed lines while upserting the others in the same call', async () => {
    const world = makeWorld(3)
    const deletedId = world.lines[1].id
    const { caught } = await runBulk(world, {
      lines: [newLineBody(7, { name: 'Appended' })],
      deleteIds: [deletedId],
    })

    expect(caught).toBeUndefined()
    expect(lineNames(world)).toEqual(['Line 1', 'Line 3', 'Appended'])
    expect(orderedLines(world).map((line) => line.lineNumber)).toEqual([1, 2, 3])
  })

  it('refuses a batch that would leave the order with no lines', async () => {
    const world = makeWorld(1)
    const { caught, em } = await runBulk(world, { deleteIds: [world.lines[0].id] })

    expect(conflictMessage(caught)).toBe('An order must contain at least one line item.')
    expect(em.flush).not.toHaveBeenCalled()
    expect(world.lines).toHaveLength(1)
  })

  it('refuses to delete a line that has shipped items', async () => {
    const world = makeWorld(2)
    const shippedLineId = world.lines[0].id
    world.shipments.push({ id: 'shipment-1', deletedAt: null })
    world.shipmentItems.push({
      id: 'shipment-item-1',
      shipment: { id: 'shipment-1' },
      orderLine: shippedLineId,
      quantity: '1',
    })

    const { caught, em } = await runBulk(world, { deleteIds: [shippedLineId] })

    expect(conflictMessage(caught)).toBe('Cannot delete a line that has shipped items.')
    expect(em.flush).not.toHaveBeenCalled()
    expect(world.lines).toHaveLength(2)
  })

  it('refuses to change the catalog reference of a line that has shipped items', async () => {
    const world = makeWorld(2)
    const shippedLine = world.lines[0]
    world.shipments.push({ id: 'shipment-1', deletedAt: null })
    world.shipmentItems.push({
      id: 'shipment-item-1',
      shipment: { id: 'shipment-1' },
      orderLine: shippedLine.id,
      quantity: '1',
    })

    const { caught, em } = await runBulk(world, {
      lines: [
        {
          id: shippedLine.id,
          kind: 'service',
          serviceId: '77777777-7777-4777-8777-777777777777',
          currencyCode: 'USD',
          quantity: 1,
          unitPriceNet: 100,
          unitPriceGross: 123,
          taxRate: 23,
        },
      ],
    })

    expect(conflictMessage(caught)).toBe(
      'You cannot change the item type or catalog reference of a line that has shipped items.',
    )
    expect(em.flush).not.toHaveBeenCalled()
    expect(shippedLine.kind).toBe('product')
  })

  it('validates every new service reference of the batch in one scoped lookup', async () => {
    const world = makeWorld(1)
    world.services.push(
      catalogServiceRow(SERVICE_ID, { tenantId: TENANT_ID, organizationId: ORG_ID }),
      catalogServiceRow(SECOND_SERVICE_ID, { tenantId: TENANT_ID, organizationId: ORG_ID }),
    )
    jest.mocked(findWithDecryption).mockClear()

    const { caught } = await runBulk(world, {
      lines: [
        newLineBody(1, { kind: 'service', serviceId: SERVICE_ID, name: 'Workshop' }),
        newLineBody(2, { kind: 'service', serviceId: SECOND_SERVICE_ID, name: 'Training' }),
        newLineBody(3, { kind: 'service', serviceId: SERVICE_ID, name: 'Follow-up' }),
      ],
    })

    expect(caught).toBeUndefined()
    expect(catalogServiceQueries(jest.mocked(findWithDecryption))).toEqual([
      {
        id: { $in: [SERVICE_ID, SECOND_SERVICE_ID] },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        deletedAt: null,
      },
    ])
    expect(lineNames(world)).toEqual(['Line 1', 'Workshop', 'Training', 'Follow-up'])
  })

  it('refuses a batch referencing a service missing from the organization and writes nothing', async () => {
    const world = makeWorld(2)
    world.services.push(catalogServiceRow(SERVICE_ID, { tenantId: TENANT_ID, organizationId: ORG_ID }))

    const { caught, em } = await runBulk(world, {
      lines: [
        { id: world.lines[0].id, currencyCode: 'USD', quantity: 4, name: 'Edited' },
        newLineBody(1, { kind: 'service', serviceId: SERVICE_ID, name: 'Workshop' }),
        newLineBody(2, { kind: 'service', serviceId: UNKNOWN_SERVICE_ID, name: 'Unknown' }),
      ],
    })

    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status).toBe(400)
    expect(conflictMessage(caught)).toContain(SERVICE_NOT_FOUND)
    expect(em.flush).not.toHaveBeenCalled()
    expect(lineNames(world)).toEqual(['Line 1', 'Line 2'])
  })

  it('keeps editing a line whose service no longer exists without looking it up', async () => {
    const world = makeWorld(1)
    world.lines[0].kind = 'service'
    world.lines[0].serviceId = SERVICE_ID
    jest.mocked(findWithDecryption).mockClear()

    const { caught } = await runBulk(world, {
      lines: [{ id: world.lines[0].id, kind: 'service', serviceId: SERVICE_ID, currencyCode: 'USD', quantity: 5 }],
    })

    expect(caught).toBeUndefined()
    expect(world.lines[0]).toMatchObject({ serviceId: SERVICE_ID, quantity: '5' })
    expect(catalogServiceQueries(jest.mocked(findWithDecryption))).toHaveLength(0)
  })

  it('moves a line earlier when lineNumber names an earlier position', async () => {
    const world = makeWorld(3)
    const { caught } = await runBulk(world, {
      lines: [{ id: world.lines[2].id, currencyCode: 'USD', quantity: 1, lineNumber: 2 }],
    })

    expect(caught).toBeUndefined()
    expect(lineNames(world)).toEqual(['Line 1', 'Line 3', 'Line 2'])
  })

  it('moves a line later when lineNumber names a later position', async () => {
    const world = makeWorld(3)
    const { caught } = await runBulk(world, {
      lines: [{ id: world.lines[0].id, currencyCode: 'USD', quantity: 1, lineNumber: 2 }],
    })

    expect(caught).toBeUndefined()
    expect(lineNames(world)).toEqual(['Line 2', 'Line 1', 'Line 3'])
  })

  it('leaves the order unchanged when lineNumber names the line it already occupies', async () => {
    const world = makeWorld(3)
    const { caught } = await runBulk(world, {
      lines: [{ id: world.lines[1].id, currencyCode: 'USD', quantity: 1, lineNumber: 2 }],
    })

    expect(caught).toBeUndefined()
    expect(lineNames(world)).toEqual(['Line 1', 'Line 2', 'Line 3'])
  })

  it('preserves the per-line status entry of lines the batch does not touch', async () => {
    const world = makeWorld(2)
    world.lines[1].statusEntryId = STATUS_ENTRY_ID
    await runBulk(world, { lines: [newLineBody(1, { name: 'Appended' })] })

    expect(world.lines.find((line) => line.name === 'Line 2')?.statusEntryId).toBe(
      STATUS_ENTRY_ID,
    )
  })

  it('writes nothing when one entry in the batch is refused', async () => {
    const world = makeWorld(2, { status: 'fulfilled' })
    const { caught, em } = await runBulk(world, {
      lines: [
        { id: world.lines[0].id, currencyCode: 'USD', quantity: 4, name: 'Edited' },
        newLineBody(1, { name: 'Appended' }),
      ],
    })

    expect(conflictMessage(caught)).toContain('fulfilled order')
    expect(em.flush).not.toHaveBeenCalled()
    expect(lineNames(world)).toEqual(['Line 1', 'Line 2'])
  })

  it('publishes the recalculated totals once, after the write commits', async () => {
    const world = makeWorld(1)
    const { caught, emitEvent, trace } = await runBulk(world, {
      lines: [newLineBody(1, { name: 'Appended' })],
    })

    expect(caught).toBeUndefined()
    const totalsEmissions = emitEvent.mock.calls.filter(([eventId]) => eventId === TOTALS_EVENT)
    expect(totalsEmissions).toHaveLength(1)
    expect(totalsEmissions[0][1]).toMatchObject({
      documentKind: 'order',
      documentId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      lineCount: 2,
    })
    expect(trace.indexOf(`emit:${TOTALS_EVENT}`)).toBeGreaterThan(trace.lastIndexOf('commit'))
  })

  it('publishes no totals when the write fails to flush', async () => {
    const world = makeWorld(1)
    const harness = makeHarness(world)
    harness.em.flush.mockRejectedValue(new Error('[internal] flush failed'))

    await expect(
      bulkHandler().execute(
        {
          body: {
            organizationId: ORG_ID,
            tenantId: TENANT_ID,
            orderId: ORDER_ID,
            lines: [newLineBody(1, { name: 'Appended' })],
          },
        } as never,
        harness.ctx as never,
      ),
    ).rejects.toThrow('flush failed')

    expect(harness.emitEvent).not.toHaveBeenCalled()
    expect(harness.em.rollback).toHaveBeenCalledTimes(1)
    expect(harness.em.commit).not.toHaveBeenCalled()
  })

  it('publishes no totals when the write fails to commit', async () => {
    const world = makeWorld(1)
    const harness = makeHarness(world)
    harness.em.commit.mockRejectedValue(new Error('[internal] commit failed'))

    await expect(
      bulkHandler().execute(
        {
          body: {
            organizationId: ORG_ID,
            tenantId: TENANT_ID,
            orderId: ORDER_ID,
            lines: [newLineBody(1, { name: 'Appended' })],
          },
        } as never,
        harness.ctx as never,
      ),
    ).rejects.toThrow('commit failed')

    expect(harness.emitEvent).not.toHaveBeenCalled()
    expect(harness.em.rollback).toHaveBeenCalledTimes(1)
  })

  it('records one audit entry whose undo payload holds the pre-batch line set', async () => {
    const world = makeWorld(2)
    const before = { order: world.order, lines: orderedLines(world).map(projectLine) }
    await runBulk(world, { lines: [newLineBody(1, { name: 'Appended' })] })

    const log = await bulkHandler().buildLog!({
      input: {} as never,
      result: { orderId: ORDER_ID, lineIds: [] } as never,
      ctx: {} as never,
      snapshots: {
        before,
        after: { order: { tenantId: TENANT_ID, organizationId: ORG_ID }, lines: [] },
      },
    })

    expect(log?.actionLabel).toBe('Update order lines')
    expect(log?.resourceId).toBe(ORDER_ID)
    expect((log?.payload as { undo: { before: unknown } }).undo.before).toBe(before)
  })

  // The batch undo delegates to `undoOrderGraph`, the one path every order-graph
  // undo takes: it locks the order, refuses with 409 when the graph moved since
  // the command ran, restores inside a single `em.transactional`, and refreshes
  // the query index. Its transaction boundary and its staleness refusal belong to
  // that helper, which is exercised end to end by
  // `__integration__/TC-SALES-042-order-undo-keeps-later-children` — including a
  // batch case. What stays worth pinning here is that the handler feeds it both
  // halves of the payload: without `after`, the staleness check has nothing to
  // compare and the refusal silently stops happening.
  it('records an undo payload carrying both graphs, so the staleness check can run', async () => {
    const world = makeWorld(2)
    const before = { order: world.order, lines: orderedLines(world).map(projectLine) }
    const after = { order: { tenantId: TENANT_ID, organizationId: ORG_ID }, lines: [] }

    const log = await bulkHandler().buildLog!({
      input: {} as never,
      result: { orderId: ORDER_ID, lineIds: [] } as never,
      ctx: {} as never,
      snapshots: { before, after },
    })

    const payload = log?.payload as { undo: { before: unknown; after: unknown } }
    expect(payload.undo.before).toBe(before)
    expect(payload.undo.after).toBe(after)
  })

  it('fails with the not-found error when the order id is unknown', async () => {
    const world = makeWorld(1)
    const harness = makeHarness(world)
    await expect(
      bulkHandler().execute(
        {
          body: {
            organizationId: ORG_ID,
            tenantId: TENANT_ID,
            orderId: MISSING_ORDER_ID,
            lines: [newLineBody(1)],
          },
        } as never,
        harness.ctx as never,
      ),
    ).rejects.toMatchObject({ status: 404 })
    expect(harness.em.flush).not.toHaveBeenCalled()
  })

  it('refuses a batch whose caller is scoped to a different tenant', async () => {
    const world = makeWorld(1)
    const { caught, em } = await runBulk(
      world,
      { lines: [newLineBody(1)] },
      OTHER_TENANT_ID,
    )

    expect(caught).toBeDefined()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses a batch that upserts and deletes the same line id', async () => {
    const world = makeWorld(2)
    const lineId = world.lines[0].id
    const { caught, em } = await runBulk(world, {
      lines: [{ id: lineId, currencyCode: 'USD', quantity: 2 }],
      deleteIds: [lineId],
    })

    expect(caught).toBeDefined()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses a batch that carries neither lines nor deleteIds', async () => {
    const world = makeWorld(1)
    const { caught, em } = await runBulk(world, { lines: [], deleteIds: [] })

    expect(caught).toBeDefined()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses a batch naming the same line id twice', async () => {
    const world = makeWorld(2)
    const lineId = world.lines[0].id
    const { caught, em } = await runBulk(world, {
      lines: [
        { id: lineId, currencyCode: 'USD', quantity: 2 },
        { id: lineId, currencyCode: 'USD', quantity: 3 },
      ],
    })

    // Two entries for one line have no defined order of application, so the
    // batch is refused rather than resolved to whichever happened to win.
    expect(caught).toBeDefined()
    expect(em.flush).not.toHaveBeenCalled()
  })
})
