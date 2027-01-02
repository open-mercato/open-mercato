/** @jest-environment node */

/**
 * Order-line edit shipment guard (issue #3993).
 *
 * A shipped order line must not be editable into an inconsistent state. The
 * upsert command loads the shipped quantity per line from `SalesShipmentItem`
 * records and rejects (409) an edit that lowers the quantity below what was
 * already shipped — the "Shipped: 4 of 2" state from the report — or that
 * changes the price/unit of a line with shipments. Lines without shipments and
 * new lines keep their previous behavior.
 */

import { createContainer, asValue, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { SalesOrder, SalesOrderLine, SalesShipment, SalesShipmentItem } from '../../data/entities'
import { createSalesDocumentLockKyselyFixture } from './salesDocumentLockFixture'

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
}))

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORDER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const LINE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const SHIPMENT_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const PRODUCT_ID = '55555555-5555-4555-8555-555555555555'
const VARIANT_ID = '66666666-6666-4666-8666-666666666666'
const SERVICE_ID = '77777777-7777-4777-8777-777777777777'

const UNIT_PRICE_NET = 100
const UNIT_PRICE_GROSS = 123
const TAX_RATE = 23
const ORDERED_QUANTITY = 4

type ShipmentItem = { shipment: { id: string }; orderLine: { id: string }; quantity: string }

function setWorld(options: {
  shipments: Array<{ id: string; status?: string | null }>
  shipmentItems: ShipmentItem[]
  quantityUnit?: string | null
  references?: Record<string, string | null>
  currencyCode?: string
  line?: Record<string, string>
}) {
  const currencyCode = options.currencyCode ?? 'USD'
  const order = {
    id: ORDER_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    deletedAt: null,
    currencyCode,
    updatedAt: new Date('2026-07-08T09:21:29.000Z'),
  }
  const orderLine = {
    id: LINE_ID,
    lineNumber: 1,
    kind: 'product',
    productId: null,
    productVariantId: null,
    serviceId: null,
    ...options.references,
    name: 'Shipped line',
    quantity: String(ORDERED_QUANTITY),
    quantityUnit: options.quantityUnit ?? null,
    normalizedQuantity: String(ORDERED_QUANTITY),
    normalizedUnit: options.quantityUnit ?? null,
    uomSnapshot: null,
    currencyCode,
    unitPriceNet: String(UNIT_PRICE_NET),
    unitPriceGross: String(UNIT_PRICE_GROSS),
    discountAmount: '0',
    discountPercent: '0',
    taxRate: String(TAX_RATE),
    taxAmount: null,
    totalNetAmount: '400',
    totalGrossAmount: '492',
    updatedAt: new Date(),
    ...options.line,
  }
  ;(globalThis as any).__lineGuardWorld = {
    order,
    orderLine,
    shipments: options.shipments,
    shipmentItems: options.shipmentItems,
  }
  return { order, orderLine }
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entityClass: unknown) => {
    const world = (globalThis as any).__lineGuardWorld
    if (entityClass === SalesOrder) return world.order
    return null
  }),
  findWithDecryption: jest.fn(async (_em: unknown, entityClass: unknown) => {
    const world = (globalThis as any).__lineGuardWorld
    if (entityClass === SalesShipment) return world.shipments
    if (entityClass === SalesShipmentItem) return world.shipmentItems
    return []
  }),
}))

function makeEm() {
  const world = () => (globalThis as any).__lineGuardWorld
  const em: any = {
    getKysely: () => createSalesDocumentLockKyselyFixture(ORDER_ID),
    fork: function () {
      return this
    },
    transactional: async (cb: (tx: unknown) => Promise<unknown>) => cb(em),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    find: jest.fn(async (entityClass: unknown) => {
      const entityName = (entityClass as { name?: string })?.name ?? ''
      if (entityName === 'SalesOrderLine') return [world().orderLine]
      return []
    }),
    findOne: jest.fn(async () => null),
    count: jest.fn(async () => 0),
    create: jest.fn((_entity: unknown, data: unknown) => data),
    persist: jest.fn(),
    remove: jest.fn(),
    nativeDelete: jest.fn(async () => 0),
    nativeUpdate: jest.fn(async () => 0),
    getUnitOfWork: () => ({ unsetIdentity: jest.fn() }),
    flush: jest.fn(async () => {}),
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
    salesCalculationService: asValue({
      calculateDocumentTotals: jest.fn(async () => ({ totals: {}, lines: [{}] })),
    }),
    currencyPrecisionService: asValue({
      getDecimalPlaces: async ({ code }: { code: string }) => (code === 'ETH' ? 18 : null),
    }),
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

function editInput(overrides: Record<string, unknown> = {}) {
  return {
    body: {
      id: LINE_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode: 'USD',
      kind: 'product',
      quantity: ORDERED_QUANTITY,
      unitPriceNet: UNIT_PRICE_NET,
      unitPriceGross: UNIT_PRICE_GROSS,
      taxRate: TAX_RATE,
      ...overrides,
    },
  }
}

async function runUpsert(input: ReturnType<typeof editInput>) {
  const handler = commandRegistry.get('sales.orders.lines.upsert')!
  const em = makeEm()
  let caught: unknown
  try {
    await handler.execute(input as never, makeCtx(em) as never)
  } catch (err) {
    caught = err
  }
  return { caught, em }
}

function partiallyShippedWorld(currencyCode: string, line: Record<string, string>) {
  return setWorld({
    shipments: [{ id: SHIPMENT_ID }],
    shipmentItems: [{ shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '1' }],
    currencyCode,
    line: { normalizedQuantity: line.quantity, ...line },
  })
}

function rescaleInput(currencyCode: string, quantity: number, totals: Record<string, string | number>) {
  return {
    body: {
      id: LINE_ID,
      orderId: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode,
      kind: 'product',
      quantity,
      ...totals,
    },
  }
}

const shippedWorld = (references?: Record<string, string | null>) =>
  setWorld({
    shipments: [{ id: SHIPMENT_ID }],
    shipmentItems: [{ shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '2' }],
    references,
  })

const REFERENCE_SHIPPED_MESSAGE =
  'You cannot change the item type or catalog reference of a line that has shipped items.'

const catalogReferences = { kind: 'product', productId: PRODUCT_ID, productVariantId: VARIANT_ID }

function undoInput(line: Record<string, unknown>) {
  return {
    logEntry: {
      commandPayload: {
        undo: {
          before: {
            order: { id: ORDER_ID, organizationId: ORG_ID, tenantId: TENANT_ID, currencyCode: 'USD' },
            lines: [{
              id: LINE_ID,
              kind: 'product',
              quantity: ORDERED_QUANTITY,
              quantityUnit: null,
              currencyCode: 'USD',
              unitPriceNet: UNIT_PRICE_NET,
              unitPriceGross: UNIT_PRICE_GROSS,
              discountAmount: 0,
              discountPercent: 0,
              taxRate: TAX_RATE,
              totalNetAmount: 400,
              totalGrossAmount: 492,
              ...line,
            }],
          },
        },
      },
    },
  }
}

async function runOrderUpdateUndo(line: Record<string, unknown>) {
  const handler = commandRegistry.get('sales.orders.update')!
  const em = makeEm()
  let caught: unknown
  try {
    await handler.undo?.({ ...undoInput(line), ctx: makeCtx(em), input: {} } as never)
  } catch (err) {
    caught = err
  }
  return { caught, em }
}

describe('sales.orders.lines.upsert shipment guard (issue #3993)', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  afterEach(() => {
    delete (globalThis as any).__lineGuardWorld
  })

  it('rejects lowering the quantity below the shipped quantity', async () => {
    shippedWorld()
    const { caught, em } = await runUpsert(editInput({ quantity: 1 }))
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects changing the unit price of a shipped line', async () => {
    shippedWorld()
    const { caught, em } = await runUpsert(
      editInput({ unitPriceNet: 50, unitPriceGross: 61.5 }),
    )
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects changing the tax rate of a shipped line', async () => {
    shippedWorld()
    const { caught, em } = await runUpsert(editInput({ taxRate: 8 }))
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    ['discount amount', { discountAmount: 25 }],
    ['discount percent', { discountPercent: 25 }],
    ['net total', { totalNetAmount: 300 }],
    ['gross total', { totalGrossAmount: 369 }],
  ])('rejects changing the %s of a shipped line', async (_label, overrides) => {
    shippedWorld()
    const { caught, em } = await runUpsert(editInput(overrides))
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects changing the quantity unit of a shipped line', async () => {
    setWorld({
      shipments: [{ id: SHIPMENT_ID }],
      shipmentItems: [{ shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '2' }],
      quantityUnit: 'pcs',
    })
    const { caught, em } = await runUpsert(editInput({ quantityUnit: 'box' }))
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects clearing the quantity unit of a shipped line', async () => {
    setWorld({
      shipments: [{ id: SHIPMENT_ID }],
      shipmentItems: [{ shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '2' }],
      quantityUnit: 'pcs',
    })
    const { caught, em } = await runUpsert(editInput({ quantityUnit: null }))
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('allows a resolved unit to be sent when the line has no stored unit', async () => {
    shippedWorld()
    const { caught } = await runUpsert(editInput({ quantity: 5, quantityUnit: 'pcs' }))
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it('allows lowering the quantity down to exactly the shipped quantity', async () => {
    shippedWorld()
    const { caught } = await runUpsert(editInput({ quantity: 2 }))
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it('allows raising the quantity on a shipped line', async () => {
    shippedWorld()
    const { caught } = await runUpsert(editInput({ quantity: 10 }))
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it('allows raising the quantity when the client echoes recomputed totals', async () => {
    // The real payload the order-line dialog sends: it always recomputes and
    // includes both totals, so locking them against the stored value rejected a
    // supported edit and blamed the price the user never touched.
    shippedWorld()
    const { caught } = await runUpsert(editInput({
      quantity: 10,
      totalNetAmount: UNIT_PRICE_NET * 10,
      totalGrossAmount: UNIT_PRICE_GROSS * 10,
    }))
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it('allows raising the quantity when the client omits the totals entirely', async () => {
    shippedWorld()
    const { caught } = await runUpsert(editInput({ quantity: 10, totalNetAmount: undefined }))
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it.each([
    ['inflated net total', { quantity: 10, totalNetAmount: 1500, totalGrossAmount: UNIT_PRICE_GROSS * 10 }],
    ['inflated gross total', { quantity: 10, totalNetAmount: UNIT_PRICE_NET * 10, totalGrossAmount: 1800 }],
    ['stale total left behind', { quantity: 10, totalNetAmount: 400, totalGrossAmount: 492 }],
  ])('rejects a quantity change carrying an %s', async (_label, overrides) => {
    // Totals must stay consistent per unit. A quantity edit may scale them; it may
    // not be used as cover for moving money while the unit price sits still.
    shippedWorld()
    const { caught, em } = await runUpsert(editInput(overrides))
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('allows lowering the quantity when the line has no shipments', async () => {
    setWorld({ shipments: [], shipmentItems: [] })
    const { caught } = await runUpsert(editInput({ quantity: 1, unitPriceNet: 5, unitPriceGross: 6 }))
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it.each(['canceled', 'cancelled'])(
    'allows lowering the quantity and editing prices when the only shipment is %s (issue #3530)',
    async (status) => {
      setWorld({
        shipments: [{ id: SHIPMENT_ID, status }],
        shipmentItems: [{ shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '4' }],
      })
      const { caught } = await runUpsert(editInput({ quantity: 1, unitPriceNet: 50, unitPriceGross: 61.5 }))
      expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
    },
  )

  it.each(['pending', 'packed'])(
    'still rejects lowering quantity or changing price when a %s shipment exists (issue #3530)',
    async (status) => {
      setWorld({
        shipments: [{ id: SHIPMENT_ID, status }],
        shipmentItems: [{ shipment: { id: SHIPMENT_ID }, orderLine: { id: LINE_ID }, quantity: '2' }],
      })
      const { caught, em } = await runUpsert(editInput({ quantity: 1 }))
      expect(isCrudHttpError(caught)).toBe(true)
      expect((caught as CrudHttpError).status).toBe(409)
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['service reference', { serviceId: SERVICE_ID }],
    ['line kind', { kind: 'service' }],
    ['product', { productId: '88888888-8888-4888-8888-888888888888' }],
    ['variant', { productVariantId: null }],
  ])('rejects changing the %s of a shipped line', async (_label, overrides) => {
    shippedWorld(catalogReferences)
    const { caught, em } = await runUpsert(editInput({ ...catalogReferences, ...overrides }))
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect((caught as CrudHttpError).body?.error).toBe(REFERENCE_SHIPPED_MESSAGE)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('allows resending the stored references of a shipped line', async () => {
    shippedWorld(catalogReferences)
    const { caught } = await runUpsert(
      editInput({ ...catalogReferences, serviceId: null, quantity: 10 }),
    )
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it('allows a shipped-line edit that omits the references', async () => {
    shippedWorld(catalogReferences)
    const { caught } = await runUpsert(editInput({ kind: undefined, quantity: 10 }))
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it('rejects undo when its snapshot would restore a different catalog reference onto a shipped line', async () => {
    shippedWorld(catalogReferences)
    const { caught, em } = await runOrderUpdateUndo({ ...catalogReferences, productId: null })
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect((caught as CrudHttpError).body?.error).toBe(REFERENCE_SHIPPED_MESSAGE)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('does not reject undo whose snapshot restores the same references onto a shipped line', async () => {
    shippedWorld(catalogReferences)
    const { caught } = await runOrderUpdateUndo({ ...catalogReferences, serviceId: null })
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it.each(['1.0000', 1])('restores a quantity-only line undo from a logged quantity %s (issue #11081)', async (quantity) => {
    partiallyShippedWorld('USD', { quantity: '2.0000', totalNetAmount: '0.2000', totalGrossAmount: '0.2460', unitPriceNet: '0.1000', unitPriceGross: '0.1230' })
    const em = makeEm()
    const payload = undoInput({
      quantity,
      unitPriceNet: '0.1000',
      unitPriceGross: '0.1230',
      discountAmount: '0.0000',
      discountPercent: '0.0000',
      taxRate: '23.0000',
      totalNetAmount: '0.1000',
      totalGrossAmount: '0.1230',
    })
    const before = { ...payload.logEntry.commandPayload.undo.before, adjustments: [] }
    await commandRegistry.get('sales.orders.lines.upsert')!.undo?.({
      logEntry: { commandPayload: JSON.parse(JSON.stringify({ undo: { before } })) },
      ctx: makeCtx(em),
      input: {},
    } as never)
    expect(em.create).toHaveBeenCalledWith(SalesOrderLine, expect.objectContaining({
      id: LINE_ID,
      quantity,
      unitPriceNet: '0.1000',
      totalNetAmount: '0.1',
      totalGrossAmount: '0.1230',
    }))
    expect(em.flush).toHaveBeenCalled()
  })

  it.each([
    ['unit price', { unitPriceNet: '99.0000' }],
    ['quantity unit', { quantityUnit: 'box' }],
    ['quantity below shipped', { quantity: '0.5000' }],
    ['inconsistent total', { totalNetAmount: '999.0000' }],
    ['exact price invisible to floats', { unitPriceNet: '100.000000000000000001' }],
  ])('rejects line undo that changes %s on a partially shipped line', async (_label, overrides) => {
    partiallyShippedWorld('USD', { quantity: '4.0000' })
    const em = makeEm()
    const payload = undoInput({ quantity: '2.0000', totalNetAmount: '200.0000', totalGrossAmount: '246.0000', ...overrides })
    let caught: unknown
    try {
      await commandRegistry.get('sales.orders.lines.upsert')!.undo?.({
        ...payload, ctx: makeCtx(em), input: {},
      } as never)
    } catch (error) {
      caught = error
    }
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })

  it('rejects undo when its snapshot would restore older prices onto a shipped line', async () => {
    shippedWorld()
    const handler = commandRegistry.get('sales.orders.update')!
    const em = makeEm()
    let caught: unknown
    try {
      await handler.undo?.({
        logEntry: {
          commandPayload: {
            undo: {
              before: {
                order: {
                  id: ORDER_ID,
                  organizationId: ORG_ID,
                  tenantId: TENANT_ID,
                  currencyCode: 'USD',
                },
                lines: [{
                  id: LINE_ID,
                  kind: 'product',
                  quantity: ORDERED_QUANTITY,
                  quantityUnit: null,
                  currencyCode: 'USD',
                  unitPriceNet: 50,
                  unitPriceGross: 61.5,
                  discountAmount: 0,
                  discountPercent: 0,
                  taxRate: TAX_RATE,
                  totalNetAmount: 400,
                  totalGrossAmount: 492,
                }],
              },
            },
          },
        },
        ctx: makeCtx(em),
        input: {},
      } as never)
    } catch (err) {
      caught = err
    }
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    ['the rounded total the line dialog sends', '16.6667'],
    ['the float product an older client sends', 16.666666666666668],
  ])('accepts a 3 to 2 quantity change of a 25.00 line carrying %s', async (_label, totalNetAmount) => {
    partiallyShippedWorld('USD', { quantity: '3', totalNetAmount: '25.00', totalGrossAmount: '30.75' })
    const { caught } = await runUpsert(
      rescaleInput('USD', 2, { totalNetAmount, totalGrossAmount: '20.5' }),
    )
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it('rejects a 3 to 2 quantity change of a 25.00 line that moves the total to 17', async () => {
    partiallyShippedWorld('USD', { quantity: '3', totalNetAmount: '25.00', totalGrossAmount: '30.75' })
    const { caught, em } = await runUpsert(
      rescaleInput('USD', 2, { totalNetAmount: 17, totalGrossAmount: '20.5' }),
    )
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('accepts a total rescaled from a line total that was itself stored rounded', async () => {
    partiallyShippedWorld('USD', { quantity: '3', totalNetAmount: '24.9999', totalGrossAmount: '30.7499' })
    const { caught } = await runUpsert(
      rescaleInput('USD', 1, { totalNetAmount: '8.3333', totalGrossAmount: '10.25' }),
    )
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it.each([
    ['rounded to the 18 ETH decimals', '0.166666666666666667'],
    ['as a float product', 0.16666666666666666],
  ])('accepts a 3 to 2 quantity change of an ETH line with the total %s', async (_label, totalNetAmount) => {
    partiallyShippedWorld('ETH', { quantity: '3', totalNetAmount: '0.25', totalGrossAmount: '0.3075' })
    const { caught } = await runUpsert(
      rescaleInput('ETH', 2, { totalNetAmount, totalGrossAmount: '0.205' }),
    )
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it.each([
    ['a unit price moved by one smallest unit', { unitPriceNet: '0.00000002' }],
    ['a unit price whose float equals the stored one', { unitPriceNet: '0.000000010000000000000001' }],
    ['a discount moved by one smallest unit', { discountAmount: '0.000000000000000002' }],
  ])('rejects %s on a shipped ETH line', async (_label, overrides) => {
    partiallyShippedWorld('ETH', {
      quantity: '3',
      unitPriceNet: '0.00000001',
      unitPriceGross: '0.0000000123',
      discountAmount: '0.000000000000000001',
      totalNetAmount: '0.00000003',
      totalGrossAmount: '0.0000000369',
    })
    const { caught, em } = await runUpsert(
      rescaleInput('ETH', 3, { unitPriceNet: '0.00000001', unitPriceGross: '0.0000000123', ...overrides }),
    )
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('accepts a quantity-only change of a shipped ETH line echoing its exact prices', async () => {
    partiallyShippedWorld('ETH', {
      quantity: '3',
      unitPriceNet: '0.00000001',
      unitPriceGross: '0.0000000123',
      discountAmount: '0.000000000000000001',
      totalNetAmount: '0.00000003',
      totalGrossAmount: '0.0000000369',
    })
    const { caught } = await runUpsert(
      rescaleInput('ETH', 2, {
        unitPriceNet: '0.00000001',
        unitPriceGross: '0.0000000123',
        discountAmount: '0.000000000000000001',
        totalNetAmount: '0.00000002',
        totalGrossAmount: '0.0000000246',
      }),
    )
    expect(isCrudHttpError(caught) && (caught as CrudHttpError).status === 409).toBe(false)
  })

  it('rejects a micro total moved by less than the old 1e-6 floor on a quantity change', async () => {
    partiallyShippedWorld('ETH', { quantity: '3', totalNetAmount: '0.00000003', totalGrossAmount: '0.0000000369' })
    const { caught, em } = await runUpsert(
      rescaleInput('ETH', 2, { totalNetAmount: '0.0000005', totalGrossAmount: '0.0000000246' }),
    )
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects a 3 to 2 quantity change of an ETH line rounded far coarser than its precision', async () => {
    partiallyShippedWorld('ETH', { quantity: '3', totalNetAmount: '0.25', totalGrossAmount: '0.3075' })
    const { caught, em } = await runUpsert(
      rescaleInput('ETH', 2, { totalNetAmount: '0.1667', totalGrossAmount: '0.205' }),
    )
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as CrudHttpError).status).toBe(409)
    expect(em.flush).not.toHaveBeenCalled()
  })
})
