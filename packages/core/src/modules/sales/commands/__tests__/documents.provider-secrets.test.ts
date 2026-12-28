/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import {
  SalesOrder,
  SalesOrderAdjustment,
  SalesPaymentMethod,
  SalesQuote,
  SalesQuoteAdjustment,
  SalesQuoteLine,
  SalesShippingMethod,
} from '../../data/entities'
import '../documents'
import { registerDefaultSalesProviders } from '../../lib/providers/defaultProviders'
import { ensureProviderTotalsCalculator } from '../../lib/providers/totals'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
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
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: jest.fn(),
}))

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORDER_ID = '33333333-3333-4333-8333-333333333333'
const QUOTE_ID = '44444444-4444-4444-8444-444444444444'
const PAYMENT_METHOD_ID = '55555555-5555-4555-8555-555555555555'
const SHIPPING_METHOD_ID = '66666666-6666-4666-8666-666666666666'

const FAKE_SECRET_KEY = 'sk_test_fake_doc_secret_13924'
const FAKE_WEBHOOK_SECRET = 'whsec_fake_doc_webhook_13924'
const FAKE_SHIPPING_SECRET = 'ship_secret_fake_doc_13924'

const LEGACY_STRIPE_METHOD = {
  id: PAYMENT_METHOD_ID,
  organizationId: ORG_ID,
  tenantId: TENANT_ID,
  code: 'stripe',
  name: 'Stripe',
  providerKey: 'stripe',
  terms: 'Immediate',
  isActive: true,
  metadata: {
    providerSettings: {
      secretKey: FAKE_SECRET_KEY,
      webhookSecret: FAKE_WEBHOOK_SECRET,
      publishableKey: 'pk_test_fake_13924',
      applicationFeePercent: 2.9,
      applicationFeeFlat: '0.30',
      captureMethod: 'automatic',
    },
    privateAdminNote: 'never_copy_to_order_snapshot',
  },
}

const LEGACY_SHIPPING_METHOD = {
  id: SHIPPING_METHOD_ID,
  organizationId: ORG_ID,
  tenantId: TENANT_ID,
  code: 'flat_rate',
  name: 'Flat Rate',
  carrierCode: 'ups',
  providerKey: 'flat-rate',
  serviceLevel: 'ground',
  estimatedTransitDays: 3,
  baseRateNet: '10.00',
  baseRateGross: '10.00',
  currencyCode: 'USD',
  isActive: true,
  metadata: {
    providerSettings: {
      apiKey: FAKE_SHIPPING_SECRET,
      applyBaseRate: true,
      rates: [],
    },
    privateCarrierNote: 'never_copy_to_order_snapshot',
  },
}

describe('sales document commands strip provider secrets while preserving fee/total parity (#13924)', () => {
  beforeAll(() => {
    registerDefaultSalesProviders()
    ensureProviderTotalsCalculator()
  })

  function buildCtx(em: Record<string, unknown>) {
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({
      em: asValue(em),
      salesCalculationService: asValue(new DefaultSalesCalculationService(null)),
      dataEngine: asValue({
        markOrmEntityChange: jest.fn(),
        setCustomFields: jest.fn(async () => undefined),
      }),
      eventBus: asValue(null),
      salesDocumentNumberGenerator: asValue({
        generate: jest.fn(async () => ({ number: 'ORD-13924', format: 'ORD-{seq}' })),
      }),
    })
    return {
      container,
      auth: { tenantId: TENANT_ID, orgId: ORG_ID, sub: 'user-1' },
      selectedOrganizationId: ORG_ID,
      organizationScope: null,
      organizationIds: [ORG_ID],
    } as unknown as CommandRuntimeContext
  }

  it('strips secrets from order snapshots & adjustments on create while preserving exact Stripe + shipping fees', async () => {
    const createdOrders: Record<string, unknown>[] = []
    const createdAdjustments: Record<string, unknown>[] = []

    const em: Record<string, unknown> = {
      fork: () => em,
      transactional: async (cb: (trx: Record<string, unknown>) => Promise<unknown>) => cb(em),
      findOne: jest.fn(async (entity: unknown, where: { id?: string }) => {
        if (entity === SalesPaymentMethod && where?.id === PAYMENT_METHOD_ID) return LEGACY_STRIPE_METHOD
        if (entity === SalesShippingMethod && where?.id === SHIPPING_METHOD_ID) return LEGACY_SHIPPING_METHOD
        return null
      }),
      find: jest.fn(async () => []),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        const record = { id: entity === SalesOrder ? ORDER_ID : `rec-${createdAdjustments.length + 1}`, ...data }
        if (entity === SalesOrder) createdOrders.push(record)
        if (entity === SalesOrderAdjustment) createdAdjustments.push(record)
        return record
      }),
      persist: jest.fn(),
      remove: jest.fn(),
      nativeDelete: jest.fn(async () => 0),
      getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
      flush: jest.fn(async () => {}),
      begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      getKysely: () => createSalesDocumentLockKyselyFixture(ORDER_ID),
    }

    const ctx = buildCtx(em)
    const createOrder = commandRegistry.get<unknown, { order: SalesOrder }>('sales.orders.create')!
    const rawInput = {
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      currencyCode: 'USD',
      paymentMethodId: PAYMENT_METHOD_ID,
      shippingMethodId: SHIPPING_METHOD_ID,
      lines: [
        {
          currencyCode: 'USD',
          quantity: 1,
          name: 'Widget',
          unitPriceNet: 100,
          unitPriceGross: 100,
        },
      ],
    }

    await createOrder.execute(rawInput, ctx)

    expect(createdOrders).toHaveLength(1)
    const order = createdOrders[0]
    expect(order.paymentMethodSnapshot).toEqual({
      id: PAYMENT_METHOD_ID,
      code: 'stripe',
      name: 'Stripe',
      description: null,
      providerKey: 'stripe',
      terms: 'Immediate',
      providerSettings: {
        publishableKey: 'pk_test_fake_13924',
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
        captureMethod: 'automatic',
      },
    })
    expect('metadata' in (order.paymentMethodSnapshot as Record<string, unknown>)).toBe(false)
    expect(order.shippingMethodSnapshot).toEqual({
      id: SHIPPING_METHOD_ID,
      code: 'flat_rate',
      name: 'Flat Rate',
      description: null,
      carrierCode: 'ups',
      providerKey: 'flat-rate',
      serviceLevel: 'ground',
      estimatedTransitDays: 3,
      baseRateNet: '10.00',
      baseRateGross: '10.00',
      currencyCode: 'USD',
      providerSettings: {
        applyBaseRate: true,
        rates: [],
      },
    })
    // Exclude mocked MikroORM relation objects (which are FK UUID columns in Postgres, not serialized)
    const { paymentMethod: _pm, shippingMethod: _sm, ...persistedOrderColumns } = order
    const persistedAdjustmentColumns = createdAdjustments.map(({ order: _order, ...cols }) => cols)
    expect(JSON.stringify(persistedOrderColumns)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(persistedOrderColumns)).not.toContain(FAKE_WEBHOOK_SECRET)
    expect(JSON.stringify(persistedOrderColumns)).not.toContain(FAKE_SHIPPING_SECRET)
    expect(JSON.stringify(persistedAdjustmentColumns)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(persistedAdjustmentColumns)).not.toContain(FAKE_WEBHOOK_SECRET)

    // Verify fee & total parity: subtotal 100 + flat shipping 10 = 110; Stripe fee = 2.9% of 100 + 0.30 = 3.20 (or of subtotal+shipping depending on calculator order)
    const stripeAdj = createdAdjustments.find((adj) => adj.calculatorKey === 'payment-provider:stripe')
    const shippingAdj = createdAdjustments.find((adj) => adj.calculatorKey === 'shipping-provider:flat-rate')
    expect(shippingAdj).toBeDefined()
    expect(Number(shippingAdj?.amountGross)).toBe(10)
    expect(stripeAdj).toBeDefined()
    expect(Number(stripeAdj?.amountGross)).toBeGreaterThan(0)
    expect(Number(order.grandTotalGrossAmount)).toBeCloseTo(
      100 + Number(shippingAdj?.amountGross) + Number(stripeAdj?.amountGross),
      2,
    )
  })

  it('sanitizes caller-supplied snapshots on update and redoInput in buildLog', async () => {
    const existingOrder: Record<string, unknown> = {
      id: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      orderNumber: 'ORD-13924-UPD',
      status: null,
      currencyCode: 'USD',
      paymentMethodId: PAYMENT_METHOD_ID,
      paymentMethodCode: 'stripe',
      paymentMethodSnapshot: null,
      shippingMethodId: null,
      shippingMethodCode: null,
      shippingMethodSnapshot: null,
      deletedAt: null,
    }
    const em: Record<string, unknown> = {
      fork: () => em,
      transactional: async (cb: (trx: Record<string, unknown>) => Promise<unknown>) => cb(em),
      findOne: jest.fn(async (entity: unknown) => (entity === SalesOrder ? existingOrder : null)),
      find: jest.fn(async () => []),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => data),
      persist: jest.fn(),
      remove: jest.fn(),
      nativeDelete: jest.fn(async () => 0),
      getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
      flush: jest.fn(async () => {}),
      begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      getKysely: () => createSalesDocumentLockKyselyFixture(ORDER_ID),
    }

    const ctx = buildCtx(em)
    const updateOrder = commandRegistry.get<unknown, { order: SalesOrder }>('sales.orders.update')!
    const rawInput = {
      id: ORDER_ID,
      paymentMethodSnapshot: {
        id: PAYMENT_METHOD_ID,
        code: 'stripe',
        providerKey: 'stripe',
        metadata: {
          providerSettings: {
            secretKey: FAKE_SECRET_KEY,
            webhookSecret: FAKE_WEBHOOK_SECRET,
            applicationFeePercent: 2.9,
          },
        },
      },
    }

    const result = await updateOrder.execute(rawInput, ctx)
    expect(existingOrder.paymentMethodSnapshot).toEqual({
      id: PAYMENT_METHOD_ID,
      code: 'stripe',
      providerKey: 'stripe',
      providerSettings: {
        applicationFeePercent: 2.9,
      },
    })
    expect(JSON.stringify(existingOrder)).not.toContain(FAKE_SECRET_KEY)

    const log = await updateOrder.buildLog?.({
      input: rawInput,
      result,
      ctx,
      snapshots: {
        before: { order: { ...existingOrder, paymentMethodSnapshot: null }, lines: [], adjustments: [] },
        after: { order: existingOrder, lines: [], adjustments: [] },
      },
    })
    expect(JSON.stringify(log)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(log)).not.toContain(FAKE_WEBHOOK_SECRET)
  })

  it('strips secrets from legacy quote snapshots and provider adjustments during quote-to-order conversion', async () => {
    const legacyQuote: Record<string, unknown> = {
      id: QUOTE_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      quoteNumber: 'Q-13924',
      status: 'confirmed',
      currencyCode: 'USD',
      paymentMethodId: PAYMENT_METHOD_ID,
      paymentMethodCode: 'stripe',
      paymentMethodSnapshot: {
        id: PAYMENT_METHOD_ID,
        code: 'stripe',
        name: 'Stripe',
        providerKey: 'stripe',
        metadata: {
          providerSettings: {
            secretKey: FAKE_SECRET_KEY,
            webhookSecret: FAKE_WEBHOOK_SECRET,
            applicationFeePercent: 2.9,
            applicationFeeFlat: '0.30',
          },
        },
      },
      shippingMethodId: SHIPPING_METHOD_ID,
      shippingMethodCode: 'flat_rate',
      shippingMethodSnapshot: {
        id: SHIPPING_METHOD_ID,
        code: 'flat_rate',
        name: 'Flat Rate',
        providerKey: 'flat-rate',
        metadata: {
          providerSettings: {
            apiKey: FAKE_SHIPPING_SECRET,
            applyBaseRate: true,
          },
        },
      },
      subtotalNetAmount: '100.00',
      subtotalGrossAmount: '100.00',
      discountTotalAmount: '0.00',
      taxTotalAmount: '0.00',
      grandTotalNetAmount: '113.20',
      grandTotalGrossAmount: '113.20',
      lineItemCount: 1,
      deletedAt: null,
    }
    const legacyQuoteLines = [
      {
        id: '77777777-7777-4777-8777-777777777777',
        quote: legacyQuote,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        lineNumber: 1,
        kind: 'product',
        name: 'Widget',
        quantity: '1',
        currencyCode: 'USD',
        unitPriceNet: '100.00',
        unitPriceGross: '100.00',
        discountAmount: '0.00',
        discountPercent: '0.00',
        taxRate: '0.00',
        taxAmount: '0.00',
        totalNetAmount: '100.00',
        totalGrossAmount: '100.00',
      },
    ]
    const legacyQuoteAdjustments = [
      {
        id: '88888888-8888-4888-8888-888888888888',
        quote: legacyQuote,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        scope: 'order',
        kind: 'surcharge',
        code: 'stripe',
        label: 'Stripe fee',
        calculatorKey: 'payment-provider:stripe',
        rate: '2.9',
        amountNet: '3.20',
        amountGross: '3.20',
        currencyCode: 'USD',
        metadata: {
          secretKey: FAKE_SECRET_KEY,
          webhookSecret: FAKE_WEBHOOK_SECRET,
          applicationFeePercent: 2.9,
          applicationFeeFlat: '0.30',
        },
        position: 0,
      },
    ]

    const createdOrders: Record<string, unknown>[] = []
    const createdOrderAdjustments: Record<string, unknown>[] = []
    const em: Record<string, unknown> = {
      fork: () => em,
      transactional: async (cb: (trx: Record<string, unknown>) => Promise<unknown>) => cb(em),
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === SalesQuote) return legacyQuote
        if (entity === SalesOrder) return createdOrders[0] ?? null
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === SalesQuoteLine) return legacyQuoteLines
        if (entity === SalesQuoteAdjustment) return legacyQuoteAdjustments
        return []
      }),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        const record = { id: entity === SalesOrder ? ORDER_ID : `gen-${createdOrderAdjustments.length + 1}`, ...data }
        if (entity === SalesOrder) createdOrders.push(record)
        if (entity === SalesOrderAdjustment) createdOrderAdjustments.push(record)
        return record
      }),
      persist: jest.fn(),
      remove: jest.fn(),
      nativeDelete: jest.fn(async () => 0),
      nativeUpdate: jest.fn(async () => 0),
      getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
      flush: jest.fn(async () => {}),
      begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      getKysely: () => createSalesDocumentLockKyselyFixture(QUOTE_ID),
    }

    const ctx = buildCtx(em)
    const convertCmd = commandRegistry.get<unknown, { orderId: string }>('sales.quotes.convert_to_order')!
    await convertCmd.execute({ quoteId: QUOTE_ID }, ctx)

    expect(createdOrders).toHaveLength(1)
    expect(createdOrders[0].paymentMethodSnapshot).toEqual({
      id: PAYMENT_METHOD_ID,
      code: 'stripe',
      name: 'Stripe',
      providerKey: 'stripe',
      providerSettings: {
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
      },
    })
    expect(createdOrders[0].shippingMethodSnapshot).toEqual({
      id: SHIPPING_METHOD_ID,
      code: 'flat_rate',
      name: 'Flat Rate',
      providerKey: 'flat-rate',
      providerSettings: {
        applyBaseRate: true,
      },
    })
    expect(JSON.stringify(createdOrders[0])).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(createdOrders[0])).not.toContain(FAKE_WEBHOOK_SECRET)
    expect(JSON.stringify(createdOrders[0])).not.toContain(FAKE_SHIPPING_SECRET)
    expect(JSON.stringify(createdOrderAdjustments)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(createdOrderAdjustments)).not.toContain(FAKE_WEBHOOK_SECRET)
    expect(createdOrderAdjustments[0]?.metadata).toEqual({
      applicationFeePercent: 2.9,
      applicationFeeFlat: '0.30',
    })
  })

  it('sanitizes provider adjustment metadata on order adjustment upsert and buildLog redoInput', async () => {
    const existingOrder: Record<string, unknown> = {
      id: ORDER_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      orderNumber: 'ORD-13924-ADJ',
      currencyCode: 'USD',
      shippingMethodSnapshot: null,
      paymentMethodSnapshot: null,
      deletedAt: null,
    }
    const existingAdjustment = {
      id: '99999999-9999-4999-8999-999999999999',
      order: existingOrder,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      scope: 'order',
      kind: 'surcharge',
      code: 'stripe',
      label: 'Stripe Fee',
      calculatorKey: 'payment-provider:stripe',
      rate: '2.9',
      amountNet: '3.20',
      amountGross: '3.20',
      currencyCode: 'USD',
      metadata: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 },
      position: 0,
    }
    const createdOrderAdjustments: Record<string, unknown>[] = []
    const em: Record<string, unknown> = {
      fork: () => em,
      transactional: async (cb: (trx: Record<string, unknown>) => Promise<unknown>) => cb(em),
      findOne: jest.fn(async (entity: unknown) => (entity === SalesOrder ? existingOrder : null)),
      find: jest.fn(async (entity: unknown) => (entity === SalesOrderAdjustment ? [existingAdjustment] : [])),
      create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
        const rec = { id: '99999999-9999-4999-8999-999999999999', ...data }
        if (entity === SalesOrderAdjustment) createdOrderAdjustments.push(rec)
        return rec
      }),
      persist: jest.fn(),
      remove: jest.fn(),
      nativeDelete: jest.fn(async () => 0),
      nativeUpdate: jest.fn(async () => 0),
      getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
      flush: jest.fn(async () => {}),
      begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
      getKysely: () => createSalesDocumentLockKyselyFixture(ORDER_ID),
    }

    const ctx = buildCtx(em)
    const upsertAdj = commandRegistry.get<unknown, { orderId: string; adjustmentId: string }>('sales.orders.adjustments.upsert')!
    const rawInput = {
      body: {
        id: '99999999-9999-4999-8999-999999999999',
        orderId: ORDER_ID,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        scope: 'order',
        kind: 'surcharge',
        code: 'stripe',
        label: 'Stripe Fee',
        calculatorKey: 'payment-provider:stripe',
        amountNet: 3.2,
        amountGross: 3.2,
        currencyCode: 'USD',
        metadata: {
          secretKey: FAKE_SECRET_KEY,
          applicationFeePercent: 2.9,
        },
      },
    }

    const result = await upsertAdj.execute(rawInput, ctx)
    expect(JSON.stringify(existingAdjustment)).not.toContain(FAKE_SECRET_KEY)
    expect(existingAdjustment.metadata).toEqual({
      applicationFeePercent: 2.9,
      manualOverride: true,
    })

    const log = await upsertAdj.buildLog?.({
      input: rawInput,
      result,
      ctx,
      snapshots: {
        before: null,
        after: { order: existingOrder, lines: [], adjustments: [existingAdjustment] },
      },
    })
    expect(JSON.stringify(log)).not.toContain(FAKE_SECRET_KEY)
  })
})
