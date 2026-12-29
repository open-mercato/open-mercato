/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import {
  ORDER_PAYMENT_LEDGER_FIELDS,
  ORDER_PAYMENT_LEDGER_WARNING_CODE,
  orderCreateSchema,
  resolveSuppliedOrderPaymentLedgerFields,
  type OrderPaymentLedgerWarning,
} from '../../data/validators'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_order: 'sales.sales_order',
      sales_order_line: 'sales.sales_order_line',
      sales_order_adjustment: 'sales.sales_order_adjustment',
      sales_quote: 'sales.sales_quote',
      sales_quote_line: 'sales.sales_quote_line',
      sales_quote_adjustment: 'sales.sales_quote_adjustment',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const warn = jest.fn()
  const logger = {
    debug: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warn,
    child: jest.fn(),
  }
  logger.child.mockReturnValue(logger)
  return {
    mockLoggerWarn: warn,
    createLogger: () => logger,
  }
})

const { mockLoggerWarn } = jest.requireMock('@open-mercato/shared/lib/logger') as {
  mockLoggerWarn: jest.Mock
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async () => null),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

const mockCreateForFeature = jest.fn(async () => [])
const mockReportError = jest.fn()

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: mockCreateForFeature }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (error: unknown, context: unknown) => mockReportError(error, context),
}))

const TEST_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const TEST_ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'

type OrderCreateResult = {
  orderId: string
  warnings?: OrderPaymentLedgerWarning[]
}

function num(value: unknown): number {
  return Number(value ?? 0)
}

function buildHarness() {
  const createdOrders: Record<string, unknown>[] = []
  const createdLines: Record<string, unknown>[] = []
  const generatedNumbers: string[] = []
  let em: Record<string, unknown>
  em = {
    fork: () => em,
    create: (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
    persist: (entity: Record<string, unknown>) => {
      if (typeof entity.orderNumber === 'string') createdOrders.push(entity)
      if ('unitPriceNet' in entity) createdLines.push(entity)
    },
    find: async () => [],
    findOne: async () => null,
    nativeDelete: async () => 0,
    remove: jest.fn(),
    flush: async () => undefined,
    begin: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    getReference: (_entity: unknown, id: unknown) => ({ id }),
  }

  const emit = jest.fn(async () => undefined)
  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({
    em: asValue(em),
    dataEngine: asValue({}),
    eventBus: asValue({
      emit,
      emitEvent: async () => undefined,
    }),
    salesCalculationService: asValue(new DefaultSalesCalculationService(null)),
    salesDocumentNumberGenerator: asValue({
      generate: async () => {
        const number = `SO-${generatedNumbers.length + 1}`
        generatedNumbers.push(number)
        return { number }
      },
    }),
  })

  const ctx: CommandRuntimeContext = {
    container,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: TEST_ORG_ID,
    organizationIds: [TEST_ORG_ID],
  }

  return { createdOrders, createdLines, generatedNumbers, ctx, emit }
}

function buildInput(extra: Record<string, unknown> = {}) {
  return {
    organizationId: TEST_ORG_ID,
    tenantId: TEST_TENANT_ID,
    currencyCode: 'USD',
    lines: [
      {
        name: 'Item',
        currencyCode: 'USD',
        quantity: 1,
        unitPriceNet: 100,
        unitPriceGross: 100,
        taxRate: 0,
        discountAmount: 0,
        discountPercent: 0,
      },
    ],
    ...extra,
  }
}

describe('orderCreateSchema — deprecated payment ledger input (#4695)', () => {
  it.each(ORDER_PAYMENT_LEDGER_FIELDS)('accepts the released %s input', (field) => {
    const result = orderCreateSchema.safeParse(buildInput({ [field]: 100 }))

    expect(result.success).toBe(true)
    expect(result.data?.[field]).toBe(100)
  })

  it('accepts zero values and reports supplied fields in canonical order', () => {
    const input = buildInput({ outstandingAmount: 0, paidTotalAmount: 0, refundedTotalAmount: 0 })

    expect(orderCreateSchema.safeParse(input).success).toBe(true)
    expect(resolveSuppliedOrderPaymentLedgerFields(input)).toEqual(ORDER_PAYMENT_LEDGER_FIELDS)
  })

  it('does not treat inherited ledger properties as supplied input', () => {
    const input = Object.create({ paidTotalAmount: 100 }) as Record<string, unknown>
    Object.assign(input, buildInput())

    expect(resolveSuppliedOrderPaymentLedgerFields(input)).toEqual([])
  })

  it('accepts a payload that omits the deprecated ledger fields', () => {
    expect(orderCreateSchema.safeParse(buildInput()).success).toBe(true)
  })
})

describe('sales.orders.create — deprecated payment ledger input (#4695)', () => {
  beforeAll(async () => {
    commandRegistry.clear?.()
    await import('../documents')
  })

  function getHandler() {
    const handler = commandRegistry.get<unknown, OrderCreateResult>('sales.orders.create')
    expect(handler).toBeTruthy()
    return handler!
  }

  it('reports notification failures without failing direct order creation', async () => {
    const { ctx, emit } = buildHarness()
    const failure = new Error('notification unavailable')
    emit.mockRejectedValueOnce(failure)

    const { orderId } = await getHandler().execute(buildInput(), ctx)

    expect(orderId).toBeTruthy()
    expect(mockReportError).toHaveBeenCalledWith(failure, {
      module: 'sales',
      code: 'sales.order_created_notification_failed',
      attributes: { orderId },
    })
  })

  it('ignores supplied totals, returns a stable warning, and logs once per process', async () => {
    const first = buildHarness()
    const second = buildHarness()

    const firstResult = await getHandler().execute(
      buildInput({ outstandingAmount: 0, paidTotalAmount: 100 }) as never,
      first.ctx,
    )
    await getHandler().execute(buildInput({ refundedTotalAmount: 25 }) as never, second.ctx)

    expect(firstResult.warnings).toEqual([
      {
        code: ORDER_PAYMENT_LEDGER_WARNING_CODE,
        fields: ['paidTotalAmount', 'outstandingAmount'],
      },
    ])
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'sales.orders.create ignored deprecated payment ledger input',
      {
        code: ORDER_PAYMENT_LEDGER_WARNING_CODE,
        fields: ['paidTotalAmount', 'outstandingAmount'],
      },
    )
    expect(first.generatedNumbers).toHaveLength(1)
    expect(first.createdOrders).toHaveLength(1)
    const order = first.createdOrders[0]
    expect(num(order.grandTotalGrossAmount)).toBeCloseTo(100, 4)
    expect(num(order.paidTotalAmount)).toBeCloseTo(0, 4)
    expect(num(order.refundedTotalAmount)).toBeCloseTo(0, 4)
    expect(num(order.outstandingAmount)).toBeCloseTo(100, 4)
  })

  it('keeps the historical clean create result and unpaid ledger', async () => {
    const { createdOrders, ctx } = buildHarness()

    const result = await getHandler().execute(buildInput() as never, ctx)

    expect(result).toEqual({ orderId: expect.any(String) })
    expect(createdOrders).toHaveLength(1)
    const order = createdOrders[0]
    expect(num(order.grandTotalGrossAmount)).toBeCloseTo(100, 4)
    expect(num(order.paidTotalAmount)).toBeCloseTo(0, 4)
    expect(num(order.refundedTotalAmount)).toBeCloseTo(0, 4)
    expect(num(order.outstandingAmount)).toBeCloseTo(100, 4)
  })
})

const DISCOUNTED_LINE_CASES = [
  {
    label: 'a gross-only line with a percentage discount',
    line: { quantity: 1, unitPriceGross: 123, taxRate: 23, discountPercent: 10 },
    unitPriceNet: 100,
    unitPriceGross: 123,
  },
  {
    label: 'a gross-only line with a line-basis amount discount',
    line: { quantity: 1, unitPriceGross: 123, taxRate: 23, discountAmount: 10, discountAmountBasis: 'line' },
    unitPriceNet: 100,
    unitPriceGross: 123,
  },
  {
    label: 'a gross-only multi-unit line with a percentage discount',
    line: { quantity: 2, unitPriceGross: 61.5, taxRate: 23, discountPercent: 10 },
    unitPriceNet: 50,
    unitPriceGross: 61.5,
  },
  {
    label: 'a gross-only multi-unit line with a per-unit amount discount',
    line: { quantity: 2, unitPriceGross: 61.5, taxRate: 23, discountAmount: 5 },
    unitPriceNet: 50,
    unitPriceGross: 61.5,
  },
  {
    label: 'a gross-only fractional-quantity line with a percentage discount',
    line: { quantity: 0.5, unitPriceGross: 246, taxRate: 23, discountPercent: 10 },
    unitPriceNet: 200,
    unitPriceGross: 246,
  },
  {
    label: 'a line with both unit prices',
    line: { quantity: 1, unitPriceNet: 100, unitPriceGross: 125, taxRate: 23, discountPercent: 10 },
    unitPriceNet: 100,
    unitPriceGross: 125,
  },
  {
    label: 'a net-only line with a percentage discount',
    line: { quantity: 1, unitPriceNet: 100, taxRate: 23, discountPercent: 10 },
    unitPriceNet: 100,
    unitPriceGross: 123,
  },
  {
    label: 'an untaxed net-only line with a line-basis amount discount',
    line: { quantity: 1, unitPriceNet: 100, discountAmount: 10, discountAmountBasis: 'line' },
    unitPriceNet: 100,
    unitPriceGross: 100,
    taxAmount: 0,
  },
  {
    label: 'a net-only multi-unit line with a per-unit amount discount',
    line: { quantity: 2, unitPriceNet: 50, taxRate: 23, discountAmount: 5 },
    unitPriceNet: 50,
    unitPriceGross: 61.5,
  },
  {
    label: 'a net-only fractional-quantity line with a percentage discount',
    line: { quantity: 0.5, unitPriceNet: 200, taxRate: 23, discountPercent: 10 },
    unitPriceNet: 200,
    unitPriceGross: 246,
  },
]

describe.each([
  ['sales.orders.create'],
  ['sales.quotes.create'],
])('%s — unit prices before the line discount (#8232, #7400)', (commandId) => {
  beforeAll(async () => {
    await import('../documents')
  })

  it.each(DISCOUNTED_LINE_CASES)('stores both unit prices before the discount for $label', async ({ line, unitPriceNet, unitPriceGross, taxAmount = 20.7 }) => {
    const { createdLines, ctx } = buildHarness()
    const handler = commandRegistry.get<unknown, unknown>(commandId)
    expect(handler).toBeTruthy()

    await handler!.execute(
      {
        organizationId: TEST_ORG_ID,
        tenantId: TEST_TENANT_ID,
        currencyCode: 'USD',
        lines: [{ kind: 'product', name: 'Discounted item', currencyCode: 'USD', ...line }],
      } as never,
      ctx,
    )

    expect(createdLines).toHaveLength(1)
    const stored = createdLines[0]
    expect(num(stored.unitPriceNet)).toBeCloseTo(unitPriceNet, 4)
    expect(num(stored.unitPriceGross)).toBeCloseTo(unitPriceGross, 4)
    expect(num(stored.discountAmount)).toBeCloseTo(10, 4)
    expect(num(stored.totalNetAmount)).toBeCloseTo(90, 4)
    expect(num(stored.taxAmount)).toBeCloseTo(taxAmount, 4)
    expect(num(stored.totalGrossAmount)).toBeCloseTo(90 + taxAmount, 4)
  })

  it('preserves the entered net precision when deriving the unit gross', async () => {
    const { createdLines, ctx } = buildHarness()
    const handler = commandRegistry.get<unknown, unknown>(commandId)
    await handler!.execute(buildInput({
      lines: [{
        kind: 'product',
        name: 'Precisely priced item',
        currencyCode: 'USD',
        quantity: 1,
        unitPriceNet: '1.012345678901234567',
        taxRate: 23,
        discountPercent: 10,
      }],
    }), ctx)

    expect(createdLines).toHaveLength(1)
    expect(createdLines[0]).toMatchObject({
      unitPriceNet: '1.012345678901234567',
      unitPriceGross: '1.245185185048518517',
    })
  })

  it('uses the unrounded discounted net when checking calculated tax', async () => {
    const { createdLines, ctx } = buildHarness()
    const handler = commandRegistry.get<unknown, unknown>(commandId)
    await handler!.execute(buildInput({
      lines: [{
        kind: 'product',
        name: 'Fractional taxable subtotal',
        currencyCode: 'USD',
        quantity: 1,
        unitPriceNet: '0.014451',
        taxRate: 50,
        discountAmount: '0.01',
      }],
    }), ctx)

    expect(createdLines).toHaveLength(1)
    expect(createdLines[0]).toMatchObject({
      unitPriceGross: '0.021677',
      totalNetAmount: '0.0045',
      taxAmount: '0.0022',
      totalGrossAmount: '0.0067',
    })
  })

  it.each([
    ['explicit tax', { taxAmount: 23 }, '123', '23'],
    ['tax implied by the supplied gross total', { totalGrossAmount: 123 }, '123', '23'],
    ['tax implied by gross with a zero rate', { taxRate: 0, totalGrossAmount: 123 }, '123', '23'],
    ['a rate overridden by explicit tax', { taxRate: 23, taxAmount: 7 }, '107', '7'],
    ['a discounted line with tax overriding its rate', { taxRate: 23, taxAmount: 7, discountAmount: 10 }, '97', '7'],
    ['a discounted line with an overriding gross total', { taxRate: 23, totalGrossAmount: 100, discountAmount: 10 }, '100', '20.7'],
    ['a low-value discounted line with explicit zero tax', { unitPriceNet: '0.02', taxRate: 23, taxAmount: 0, discountAmount: '0.01' }, '0.01', '0'],
    ['a low-value discounted line with a small tax override', { unitPriceNet: '0.02', taxRate: 23, taxAmount: '0.0022', discountAmount: '0.01' }, '0.0122', '0.0022'],
    ['a low-value discounted line with a small gross override', { unitPriceNet: '0.02', taxRate: 23, totalGrossAmount: '0.0122', discountAmount: '0.01' }, '0.0122', '0.0023'],
  ])('retains the existing unit gross for %s', async (_label, pricing, grossAmount, taxAmount) => {
    const { createdLines, ctx } = buildHarness()
    const handler = commandRegistry.get<unknown, unknown>(commandId)
    await handler!.execute(buildInput({
      lines: [{
        kind: 'product',
        name: 'Line with supplied amounts',
        currencyCode: 'USD',
        quantity: 1,
        unitPriceNet: 100,
        ...pricing,
      }],
    }), ctx)

    expect(createdLines).toHaveLength(1)
    expect(createdLines[0]).toMatchObject({
      unitPriceGross: grossAmount,
      totalGrossAmount: grossAmount,
      taxAmount,
    })
  })
})
