/** @jest-environment node */

/**
 * Line `discount_amount` contract coverage — spec
 * `.ai/specs/2026-08-07-sales-line-discount-amount-contract.md`, issue #3757.
 *
 * The column stores the discount for the whole line, but the calculation engine
 * used to read it back as a per-unit rate, so every recalculation multiplied it
 * by the line quantity again. These tests drive the real
 * `sales.orders.lines.upsert` command against the real calculation service and
 * assert the property that pins the contract: recalculating a document must not
 * move a line that nobody edited.
 *
 * The upsert path is the one that matters here, and not only for the edited
 * line: it rebuilds *every* line of the order and runs each one back through
 * `createLineSnapshotFromInput`. An implementation that tags the edited line
 * correctly but lets the untouched ones lose their stored-row origin passes a
 * naive single-line test and still re-inflates the rest of the order.
 */

import { createContainer, asValue, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import { SalesOrder, SalesQuote, SalesShipment, SalesShipmentItem } from '../../data/entities'
import { createSalesDocumentLockKyselyFixture } from './salesDocumentLockFixture'
import { omitNullLineNumerics } from '../../lib/lineSnapshotInput'
import { registerShippingProvider } from '../../lib/providers/registry'
import { ensureProviderTotalsCalculator } from '../../lib/providers/totals'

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
  deriveResourceFromCommandId: jest.fn(() => null),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: jest.fn(async () => undefined) }),
}))

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORDER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const EDITED_LINE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const UNTOUCHED_LINE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

type PersistedLine = {
  id: string
  quantity: string
  unitPriceNet: string
  unitPriceGross: string
  discountAmount: string
  discountPercent: string
  totalNetAmount: string
  totalGrossAmount: string
}

function buildLine(overrides: Partial<PersistedLine> & { id: string }): PersistedLine & Record<string, unknown> {
  return {
    lineNumber: 1,
    kind: 'product',
    productId: null,
    productVariantId: null,
    name: 'Line',
    quantityUnit: null,
    normalizedQuantity: null,
    normalizedUnit: null,
    uomSnapshot: null,
    currencyCode: 'USD',
    taxRate: '0',
    taxAmount: null,
    configuration: null,
    promotionCode: null,
    metadata: null,
    customFieldSetId: null,
    updatedAt: new Date(),
    quantity: '1',
    unitPriceNet: '0',
    unitPriceGross: '0',
    discountAmount: '0',
    discountPercent: '0',
    totalNetAmount: '0',
    totalGrossAmount: '0',
    ...overrides,
  } as PersistedLine & Record<string, unknown>
}

function setWorld(lines: Array<PersistedLine & Record<string, unknown>>) {
  const order = {
    id: ORDER_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    deletedAt: null,
    currencyCode: 'USD',
    shippingMethodSnapshot: null,
    paymentMethodSnapshot: null,
    shippingMethodId: null,
    paymentMethodId: null,
    shippingMethodCode: null,
    paymentMethodCode: null,
    paidTotalAmount: '0',
    refundedTotalAmount: '0',
    updatedAt: new Date('2026-08-26T00:00:00.000Z'),
  }
  ;(globalThis as any).__discountWorld = { order, lines }
  return order
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entityClass: unknown) => {
    const world = (globalThis as any).__discountWorld
    if (entityClass === SalesOrder || entityClass === SalesQuote) return world.order
    return null
  }),
  findWithDecryption: jest.fn(async (_em: unknown, entityClass: unknown) => {
    const world = (globalThis as any).__discountWorld
    const entityName = (entityClass as { name?: string })?.name ?? ''
    if (entityName === 'SalesOrderLine' || entityName === 'SalesQuoteLine') return [...world.lines]
    if (entityClass === SalesShipment) return []
    if (entityClass === SalesShipmentItem) return []
    return []
  }),
}))

function makeEm() {
  const world = () => (globalThis as any).__discountWorld
  const em: any = {
    getKysely: () => createSalesDocumentLockKyselyFixture(ORDER_ID),
    fork: function () {
      return this
    },
    transactional: async (cb: (tx: unknown) => Promise<unknown>) => cb(em),
    find: jest.fn(async (entityClass: unknown) => {
      const entityName = (entityClass as { name?: string })?.name ?? ''
      if (entityName === 'SalesOrderLine' || entityName === 'SalesQuoteLine') return [...world().lines]
      return []
    }),
    findOne: jest.fn(async () => null),
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, data: unknown) => data),
    persist: jest.fn(),
    nativeDelete: jest.fn(async () => 0),
    remove: jest.fn(),
    flush: jest.fn(async () => {}),
    // `withAtomicFlush({ transaction: true })` drives the EM transaction API
    // directly rather than through `em.transactional`, and checks the unit of
    // work for leftover change sets before committing.
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    isInTransaction: jest.fn(() => false),
    getUnitOfWork: jest.fn(() => ({
      getChangeSets: () => [],
      computeChangeSets: () => {},
    })),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    getConnection: () => ({ execute: jest.fn(async () => [{ value: 1 }]) }),
  }
  return em
}

function makeCtx(em: unknown) {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(em),
    dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
    salesCalculationService: asValue(new DefaultSalesCalculationService(null)),
    salesDocumentNumberGenerator: asValue({ generate: async () => ({ number: 'SO-1' }) }),
  })
  return {
    container,
    auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: new Request('https://example.test/api/sales/order-lines', { method: 'PUT' }),
  }
}

/**
 * Run the upsert and read back what each line was written with. The command
 * mutates the same line objects the world holds, so reading them afterwards is
 * reading the persisted state.
 */
async function runUpsert(body: Record<string, unknown>, commandId = 'sales.orders.lines.upsert') {
  const handler = commandRegistry.get(commandId)!
  const em = makeEm()
  await handler.execute({ body } as never, makeCtx(em) as never)
  const world = (globalThis as any).__discountWorld
  const byId = new Map<string, PersistedLine>()
  for (const line of world.lines) byId.set(line.id, line)
  return byId
}

/**
 * Deleting a line rebuilds and recalculates every *remaining* line through the
 * same `createLineSnapshotFromInput` path the upsert uses, so it carries the
 * identical origin-preservation requirement — and no caller-supplied discount
 * is in play at all, which makes it purely a test of the rebuild.
 */
async function runLineDelete(lineId: string) {
  const handler = commandRegistry.get('sales.orders.lines.delete')!
  const em = makeEm()
  await handler.execute(
    { body: { id: lineId, orderId: ORDER_ID, organizationId: ORG_ID, tenantId: TENANT_ID } } as never,
    makeCtx(em) as never,
  )
  const world = (globalThis as any).__discountWorld
  const byId = new Map<string, PersistedLine>()
  for (const line of world.lines) byId.set(line.id, line)
  return byId
}

/**
 * Run a real document create and return the line rows it persisted, so a later
 * recalculation starts from exactly what the create wrote.
 */
async function runDocumentCreate(
  commandId: string,
  lines: Array<Record<string, unknown>>,
): Promise<Array<PersistedLine & Record<string, unknown>>> {
  setWorld([])
  const handler = commandRegistry.get(commandId)!
  const em = makeEm()
  await handler.execute(
    { organizationId: ORG_ID, tenantId: TENANT_ID, currencyCode: 'USD', lines } as never,
    makeCtx(em) as never,
  )
  return (em.persist.mock.calls as Array<[PersistedLine & Record<string, unknown>]>)
    .map(([entity]) => entity)
    .filter((entity) => 'unitPriceNet' in entity)
}

function num(value: unknown): number {
  return Number(value ?? 0)
}

describe('sales.orders.lines.upsert — line discount contract (#3757)', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  afterEach(() => {
    delete (globalThis as any).__discountWorld
  })

  it('leaves a percentage-discounted multi-unit line untouched when it is re-upserted', async () => {
    // 3 x 85.00 at 5% → a 12.75 line-total discount and a 242.25 net.
    setWorld([
      buildLine({
        id: EDITED_LINE_ID,
        quantity: '3',
        unitPriceNet: '85',
        unitPriceGross: '85',
        discountAmount: '12.75',
        discountPercent: '5',
        totalNetAmount: '242.25',
        totalGrossAmount: '242.25',
      }),
    ])

    const lines = await runUpsert({
      id: EDITED_LINE_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode: 'USD',
      kind: 'product',
      quantity: 3,
      unitPriceNet: 85,
      unitPriceGross: 85,
      taxRate: 0,
    })

    const edited = lines.get(EDITED_LINE_ID)!
    expect(num(edited.discountAmount)).toBeCloseTo(12.75, 4)
    expect(num(edited.totalNetAmount)).toBeCloseTo(242.25, 4)
  })

  it('does not re-inflate the discount of a line the caller never edited', async () => {
    // The regression a single-line test cannot see: the upsert rebuilds *every*
    // line of the order and runs each back through `createLineSnapshotFromInput`,
    // so an untouched line's stored-row origin has to survive that rebuild.
    //
    // The untouched line is deliberately amount-only. A line carrying a
    // percentage would be healed by percentage-first precedence no matter what
    // origin its amount was tagged with, which would make this test pass
    // against a broken implementation.
    setWorld([
      buildLine({
        id: EDITED_LINE_ID,
        lineNumber: 1,
        quantity: '1',
        unitPriceNet: '10',
        unitPriceGross: '10',
        totalNetAmount: '10',
        totalGrossAmount: '10',
      } as Partial<PersistedLine> & { id: string }),
      buildLine({
        id: UNTOUCHED_LINE_ID,
        lineNumber: 2,
        quantity: '3',
        unitPriceNet: '85',
        unitPriceGross: '85',
        discountAmount: '12.75',
        discountPercent: '0',
        totalNetAmount: '242.25',
        totalGrossAmount: '242.25',
      } as Partial<PersistedLine> & { id: string }),
    ])

    const lines = await runUpsert({
      id: EDITED_LINE_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode: 'USD',
      kind: 'product',
      quantity: 1,
      unitPriceNet: 10,
      unitPriceGross: 10,
      taxRate: 0,
    })

    const untouched = lines.get(UNTOUCHED_LINE_ID)!
    expect(num(untouched.discountAmount)).toBeCloseTo(12.75, 4)
    expect(num(untouched.totalNetAmount)).toBeCloseTo(242.25, 4)
  })

  it('keeps an amount-only line stable across a re-upsert that re-sends nothing', async () => {
    // No percentage to re-derive from, so the stored line total is authoritative
    // and must be read as a line total rather than multiplied out again.
    setWorld([
      buildLine({
        id: EDITED_LINE_ID,
        quantity: '4',
        unitPriceNet: '25',
        unitPriceGross: '25',
        discountAmount: '10',
        discountPercent: '0',
        totalNetAmount: '90',
        totalGrossAmount: '90',
      }),
    ])

    const lines = await runUpsert({
      id: EDITED_LINE_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode: 'USD',
      kind: 'product',
      quantity: 4,
      unitPriceNet: 25,
      unitPriceGross: 25,
      taxRate: 0,
    })

    const edited = lines.get(EDITED_LINE_ID)!
    expect(num(edited.discountAmount)).toBeCloseTo(10, 4)
    expect(num(edited.totalNetAmount)).toBeCloseTo(90, 4)
  })

  it('lets the stored percentage win over an amount the caller sends (decision D2)', async () => {
    // The upsert inherits `discount_percent` from the stored row, so a caller
    // that sends only an amount loses it. That cost is accepted and documented
    // in UPGRADE_NOTES.md; the escape is to send `discountPercent: 0` too.
    setWorld([
      buildLine({
        id: EDITED_LINE_ID,
        quantity: '3',
        unitPriceNet: '85',
        unitPriceGross: '85',
        discountAmount: '12.75',
        discountPercent: '5',
        totalNetAmount: '242.25',
        totalGrossAmount: '242.25',
      }),
    ])

    const lines = await runUpsert({
      id: EDITED_LINE_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode: 'USD',
      kind: 'product',
      quantity: 3,
      unitPriceNet: 85,
      unitPriceGross: 85,
      taxRate: 0,
      discountAmount: 20,
    })

    const edited = lines.get(EDITED_LINE_ID)!
    expect(num(edited.discountAmount)).toBeCloseTo(12.75, 4)
  })

  it('honours a caller amount once the inherited percentage is explicitly cleared', async () => {
    setWorld([
      buildLine({
        id: EDITED_LINE_ID,
        quantity: '3',
        unitPriceNet: '85',
        unitPriceGross: '85',
        discountAmount: '12.75',
        discountPercent: '5',
        totalNetAmount: '242.25',
        totalGrossAmount: '242.25',
      }),
    ])

    const lines = await runUpsert({
      id: EDITED_LINE_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode: 'USD',
      kind: 'product',
      quantity: 3,
      unitPriceNet: 85,
      unitPriceGross: 85,
      taxRate: 0,
      discountPercent: 0,
      discountAmount: 20,
      discountAmountBasis: 'line',
    })

    const edited = lines.get(EDITED_LINE_ID)!
    expect(num(edited.discountAmount)).toBeCloseTo(20, 4)
    expect(num(edited.totalNetAmount)).toBeCloseTo(235, 4)
  })

  it('heals a row whose stored discount the old engine had already re-inflated', async () => {
    // The #3757 reproduction row: the runaway ended at 255, which equals the
    // whole line subtotal, so the line's net had collapsed to 0.
    setWorld([
      buildLine({
        id: EDITED_LINE_ID,
        quantity: '3',
        unitPriceNet: '85',
        unitPriceGross: '85',
        discountAmount: '255',
        discountPercent: '5',
        totalNetAmount: '0',
        totalGrossAmount: '242.25',
      }),
    ])

    const lines = await runUpsert({
      id: EDITED_LINE_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode: 'USD',
      kind: 'product',
      quantity: 3,
      unitPriceNet: 85,
      unitPriceGross: 85,
      taxRate: 0,
    })

    const edited = lines.get(EDITED_LINE_ID)!
    expect(num(edited.discountAmount)).toBeCloseTo(12.75, 4)
    expect(num(edited.totalNetAmount)).toBeCloseTo(242.25, 4)
  })
  it('does not re-inflate the remaining lines when another line is deleted', async () => {
    // Deleting a line recalculates the whole document. The surviving
    // amount-only discounted line must come through the rebuild unchanged.
    setWorld([
      buildLine({
        id: EDITED_LINE_ID,
        lineNumber: 1,
        quantity: '1',
        unitPriceNet: '10',
        unitPriceGross: '10',
        totalNetAmount: '10',
        totalGrossAmount: '10',
      } as Partial<PersistedLine> & { id: string }),
      buildLine({
        id: UNTOUCHED_LINE_ID,
        lineNumber: 2,
        quantity: '4',
        unitPriceNet: '25',
        unitPriceGross: '25',
        discountAmount: '10',
        discountPercent: '0',
        totalNetAmount: '90',
        totalGrossAmount: '90',
      } as Partial<PersistedLine> & { id: string }),
    ])

    const lines = await runLineDelete(EDITED_LINE_ID)

    const survivor = lines.get(UNTOUCHED_LINE_ID)!
    expect(num(survivor.discountAmount)).toBeCloseTo(10, 4)
    expect(num(survivor.totalNetAmount)).toBeCloseTo(90, 4)
  })
})

describe.each([
  { createCommandId: 'sales.orders.create', upsertCommandId: 'sales.orders.lines.upsert', documentIdField: 'orderId' },
  { createCommandId: 'sales.quotes.create', upsertCommandId: 'sales.quotes.lines.upsert', documentIdField: 'quoteId' },
])('$upsertCommandId — a line created with a unit gross only (#8232)', ({ createCommandId, upsertCommandId, documentIdField }) => {
  beforeAll(async () => {
    await import('../documents')
  })

  afterEach(() => {
    delete (globalThis as any).__discountWorld
  })

  it.each([
    {
      label: 'a percentage discount',
      line: { quantity: 1, unitPriceGross: 123, taxRate: 23, discountPercent: 10 },
      unitPriceNet: 100,
    },
    {
      label: 'a line-basis amount discount',
      line: { quantity: 1, unitPriceGross: 123, taxRate: 23, discountAmount: 10, discountAmountBasis: 'line' },
      unitPriceNet: 100,
    },
    {
      label: 'a percentage discount on two units',
      line: { quantity: 2, unitPriceGross: 61.5, taxRate: 23, discountPercent: 10 },
      unitPriceNet: 50,
    },
    {
      label: 'a per-unit amount discount on two units',
      line: { quantity: 2, unitPriceGross: 61.5, taxRate: 23, discountAmount: 5 },
      unitPriceNet: 50,
    },
    {
      label: 'a percentage discount on half a unit',
      line: { quantity: 0.5, unitPriceGross: 246, taxRate: 23, discountPercent: 10 },
      unitPriceNet: 200,
    },
    {
      label: 'both unit prices (control)',
      line: { quantity: 1, unitPriceNet: 100, unitPriceGross: 123, taxRate: 23, discountPercent: 10 },
      unitPriceNet: 100,
    },
  ])('keeps the totals of a line with $label when another line is upserted', async ({ line, unitPriceNet }) => {
    const [createdLine, createdOtherLine] = await runDocumentCreate(createCommandId, [
      { kind: 'product', lineNumber: 1, name: 'Discounted item', currencyCode: 'USD', ...line },
      {
        kind: 'product',
        lineNumber: 2,
        name: 'Other item',
        currencyCode: 'USD',
        quantity: 1,
        unitPriceNet: 10,
        unitPriceGross: 10,
        taxRate: 0,
      },
    ])

    setWorld([
      { ...createdLine, id: UNTOUCHED_LINE_ID, updatedAt: new Date() },
      { ...createdOtherLine, id: EDITED_LINE_ID, updatedAt: new Date() },
    ])

    const lines = await runUpsert(
      {
        id: EDITED_LINE_ID,
        [documentIdField]: ORDER_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        currencyCode: 'USD',
        kind: 'product',
        quantity: 1,
        unitPriceNet: 10,
        unitPriceGross: 10,
        taxRate: 0,
      },
      upsertCommandId,
    )

    const untouched = lines.get(UNTOUCHED_LINE_ID)! as PersistedLine & Record<string, unknown>
    expect(num(untouched.totalNetAmount)).toBeCloseTo(90, 4)
    expect(num(untouched.taxAmount)).toBeCloseTo(20.7, 4)
    expect(num(untouched.totalGrossAmount)).toBeCloseTo(110.7, 4)
    expect(num(untouched.unitPriceNet)).toBeCloseTo(unitPriceNet, 4)

    const document = (globalThis as any).__discountWorld.order
    expect(num(document.grandTotalNetAmount)).toBeCloseTo(100, 4)
    expect(num(document.taxTotalAmount)).toBeCloseTo(20.7, 4)
    expect(num(document.grandTotalGrossAmount)).toBeCloseTo(120.7, 4)
  })
})

describe.each([
  { upsertCommandId: 'sales.orders.lines.upsert', documentIdField: 'orderId' },
  { upsertCommandId: 'sales.quotes.lines.upsert', documentIdField: 'quoteId' },
])('$upsertCommandId — clearing the discount of an existing line', ({ upsertCommandId, documentIdField }) => {
  beforeAll(async () => {
    await import('../documents')
  })

  afterEach(() => {
    delete (globalThis as any).__discountWorld
  })

  it.each([
    { label: 'an explicit null discountAmount', discount: { discountAmount: null }, totalNetAmount: 100 },
    { label: 'an explicit zero discountAmount', discount: { discountAmount: 0 }, totalNetAmount: 100 },
    { label: 'an omitted discountAmount', discount: {}, totalNetAmount: 90 },
  ])('writes the line total for $label', async ({ discount, totalNetAmount }) => {
    setWorld([
      buildLine({
        id: EDITED_LINE_ID,
        quantity: '4',
        unitPriceNet: '25',
        unitPriceGross: '25',
        discountAmount: '10',
        discountPercent: '0',
        totalNetAmount: '90',
        totalGrossAmount: '90',
      }),
    ])

    const lines = await runUpsert(
      {
        id: EDITED_LINE_ID,
        [documentIdField]: ORDER_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        currencyCode: 'USD',
        kind: 'product',
        quantity: 4,
        unitPriceNet: 25,
        unitPriceGross: 25,
        discountPercent: 0,
        taxRate: 0,
        ...discount,
      },
      upsertCommandId,
    )

    const edited = lines.get(EDITED_LINE_ID)!
    expect(num(edited.totalNetAmount)).toBeCloseTo(totalNetAmount, 4)
    expect(num(edited.discountAmount)).toBeCloseTo(100 - totalNetAmount, 4)
  })
})

describe.each([
  { createCommandId: 'sales.orders.create' },
  { createCommandId: 'sales.quotes.create' },
])('$createCommandId — a numeric null on a computed line', ({ createCommandId }) => {
  beforeAll(async () => {
    await import('../documents')
  })

  afterEach(() => {
    delete (globalThis as any).__discountWorld
  })

  const GROSS_ONLY_LINE = {
    kind: 'product',
    lineNumber: 1,
    name: 'Gross-priced item',
    currencyCode: 'USD',
    quantity: 1,
    unitPriceNet: null,
    unitPriceGross: 120,
    taxRate: 20,
  }

  it('keeps reading an explicit null unit net price as zero', async () => {
    const [line] = await runDocumentCreate(createCommandId, [GROSS_ONLY_LINE])
    expect(num(line.unitPriceNet)).toBe(0)
  })

  it('derives the unit net price from gross once omitNullLineNumerics drops the null', async () => {
    const [line] = await runDocumentCreate(createCommandId, [omitNullLineNumerics(GROSS_ONLY_LINE)])
    expect(num(line.unitPriceNet)).toBeCloseTo(100, 4)
    expect(num(line.totalNetAmount)).toBeCloseTo(100, 4)
    expect(num(line.totalGrossAmount)).toBeCloseTo(120, 4)
  })
})

describe('document currency integrity at persistence boundaries', () => {
  beforeAll(async () => {
    await import('../documents')
  })

  it.each(['sales.orders.create', 'sales.quotes.create'])('rejects native PLN lines on a USD document in %s', async (commandId) => {
    await expect(runDocumentCreate(commandId, [{ kind: 'product', name: 'PLN catalog item', currencyCode: 'PLN', quantity: 2, unitPriceNet: 100, unitPriceGross: 100 }])).rejects.toMatchObject({ status: 400 })
  })

  it.each([
    ['sales.orders.lines.upsert', 'orderId'],
    ['sales.quotes.lines.upsert', 'quoteId'],
  ])('does not silently switch an empty document currency in %s', async (commandId, documentKey) => {
    const document = setWorld([])
    const em = makeEm()
    await expect(commandRegistry.get(commandId)!.execute({ body: {
      [documentKey]: ORDER_ID, organizationId: ORG_ID, tenantId: TENANT_ID,
      kind: 'service', name: 'PLN service', currencyCode: 'PLN', quantity: 1, unitPriceNet: 100, unitPriceGross: 100,
    } } as never, makeCtx(em) as never)).rejects.toMatchObject({ status: 400 })
    expect(document.currencyCode).toBe('USD')
    expect(em.persist).not.toHaveBeenCalled()
  })

  it.each([
    ['sales.orders.adjustments.upsert', 'orderId'],
    ['sales.quotes.adjustments.upsert', 'quoteId'],
  ])('rejects a foreign shipping cost before persisting totals in %s', async (commandId, documentKey) => {
    const document = setWorld([buildLine({ id: EDITED_LINE_ID, quantity: '3', unitPriceNet: '100', unitPriceGross: '100', discountAmount: '0', discountPercent: '0', totalNetAmount: '300', totalGrossAmount: '300' })])
    const em = makeEm()
    await expect(commandRegistry.get(commandId)!.execute({ body: {
      [documentKey]: ORDER_ID, organizationId: ORG_ID, tenantId: TENANT_ID,
      kind: 'shipping', scope: 'order', currencyCode: 'PLN', amountNet: 19.8, amountGross: 19.8,
    } } as never, makeCtx(em) as never)).rejects.toMatchObject({ status: 400 })
    expect(document.currencyCode).toBe('USD')
    expect(em.persist).not.toHaveBeenCalled()
  })
  it('persists same-currency shipping without changing the existing line amounts', async () => {
    const line = buildLine({ id: EDITED_LINE_ID, quantity: '3', unitPriceNet: '100', unitPriceGross: '123', discountAmount: '0', discountPercent: '0', totalNetAmount: '300', totalGrossAmount: '369' })
    const document = setWorld([line])
    const em = makeEm()
    await commandRegistry.get('sales.orders.adjustments.upsert')!.execute({ body: {
      orderId: ORDER_ID, organizationId: ORG_ID, tenantId: TENANT_ID,
      kind: 'shipping', scope: 'order', currencyCode: 'USD', amountNet: 19.8, amountGross: 19.8,
    } } as never, makeCtx(em) as never)
    expect(document.currencyCode).toBe('USD')
    expect(num((document as Record<string, unknown>).grandTotalNetAmount)).toBeCloseTo(319.8, 4)
    expect(line.totalNetAmount).toBe('300')
    expect(em.persist).toHaveBeenCalledWith(expect.objectContaining({ currencyCode: 'USD', amountNet: '19.8' }))
  })

  it('persists an explicit PLN shipping charge and PLN totals on a PLN order', async () => {
    const line = buildLine({ id: EDITED_LINE_ID, quantity: '3', unitPriceNet: '100', unitPriceGross: '123', discountAmount: '0', discountPercent: '0', totalNetAmount: '300', totalGrossAmount: '369' })
    Object.assign(line, { currencyCode: 'PLN', taxRate: '23', taxAmount: '69' })
    const document = setWorld([line])
    document.currencyCode = 'PLN'
    const quote = { providerKey: 'test-foreign-carrier', currencyCode: 'USD', baseRateNet: '10', baseRateGross: '12.3' }
    Object.assign(document, { shippingMethodSnapshot: quote })
    const calculate = jest.fn(async () => ({ adjustments: [{ kind: 'shipping' as const, amountNet: 10, amountGross: 12.3, currencyCode: 'USD' }] }))
    const unregister = registerShippingProvider({ key: 'test-foreign-carrier', label: 'Test carrier', calculate })
    ensureProviderTotalsCalculator()
    try {
      const em = makeEm()
      await commandRegistry.get('sales.orders.adjustments.upsert')!.execute({ body: {
        orderId: ORDER_ID, organizationId: ORG_ID, tenantId: TENANT_ID,
        kind: 'shipping', scope: 'order', currencyCode: 'PLN', amountNet: '80', amountGross: '98.4',
        metadata: { shipmentId: 'shipment-id', shippingMethodId: 'usd-method', calculation: 'manual_document_currency', taxRate: 23, taxRateId: 'chosen-tax-class', manualOverride: true },
        calculatorKey: 'shipping-provider:test-foreign-carrier',
      } } as never, makeCtx(em) as never)
      expect(document.currencyCode).toBe('PLN')
      expect(num((document as Record<string, unknown>).grandTotalNetAmount)).toBeCloseTo(380, 4)
      expect(num((document as Record<string, unknown>).grandTotalGrossAmount)).toBeCloseTo(467.4, 4)
      expect(num((document as Record<string, unknown>).taxTotalAmount)).toBeCloseTo(87.4, 4)
      expect(line.totalNetAmount).toBe('300')
      expect(em.persist).toHaveBeenCalledWith(expect.objectContaining({ currencyCode: 'PLN', amountNet: '80', amountGross: '98.4' }))
      expect(calculate).not.toHaveBeenCalled()
      expect(document.shippingMethodSnapshot).toEqual(quote)
    } finally {
      unregister()
    }
  })

  it.each(['document', 'line', 'adjustment'] as const)('rejects foreign calculator output at the %s boundary without persisting', async (boundary) => {
    const line = buildLine({ id: EDITED_LINE_ID, unitPriceNet: '100', unitPriceGross: '123', totalNetAmount: '100', totalGrossAmount: '123' })
    const document = setWorld([line])
    const before = structuredClone({ document, line })
    const em = makeEm()
    const ctx = makeCtx(em)
    const calculation = new DefaultSalesCalculationService(null)
    ctx.container.register('salesCalculationService', asValue({
      calculateLine: calculation.calculateLine.bind(calculation),
      calculateDocumentTotals: async (input: Parameters<DefaultSalesCalculationService['calculateDocumentTotals']>[0]) => {
        const result = await calculation.calculateDocumentTotals(input)
        if (boundary === 'document') result.currencyCode = 'EUR'
        if (boundary === 'line') result.lines[0].line.currencyCode = 'EUR'
        if (boundary === 'adjustment') result.adjustments[0].currencyCode = 'EUR'
        return result
      },
    }))
    await expect(commandRegistry.get('sales.orders.adjustments.upsert')!.execute({ body: {
      orderId: ORDER_ID, organizationId: ORG_ID, tenantId: TENANT_ID,
      kind: 'shipping', scope: 'order', currencyCode: 'USD', amountNet: '10', amountGross: '10',
    } } as never, ctx as never)).rejects.toMatchObject({ status: 400 })
    expect(em.persist).not.toHaveBeenCalled()
    expect({ document, line }).toEqual(before)
  })

})
