/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { CurrencyPrecisionService } from '@open-mercato/core/modules/currencies/services/currencyPrecisionService'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { parseDecimal } from '@open-mercato/shared/lib/decimal'
import * as salesEntities from '../../data/entities'
import { SalesOrder, SalesOrderLine, SalesQuote } from '../../data/entities'
import type { SalesDocumentCalculationResult } from '../../lib/types'
import { DefaultSalesCalculationService } from '../salesCalculationService'
import { createSalesDocumentLookupService, type SalesLookupDocument } from '../salesDocumentLookupService'
import '../../commands/payments'
import '../../commands/documents'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: async () => undefined }),
}))

jest.mock('../../events', () => ({
  emitSalesEvent: async () => undefined,
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)

type Scope = { tenantId: string; organizationId: string }
type PaymentResult = { paymentId: string; duplicate?: boolean }

/**
 * `salesDocumentLookupService` against real PostgreSQL and documents and payments written by
 * the real command bus (checkout spec §3.3 "Peer reads go through services", §7.2 "Payment
 * operation key"): every read is scoped, returns only live documents, and answers a payment
 * key the way `sales.payments.create` would.
 */
describeWithPostgres('salesDocumentLookupService against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  let lastTotals: SalesDocumentCalculationResult['totals'] | null = null

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_document_lookup', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_document_lookup',
      user: 'postgres',
      password,
      entities: [...SALES_ENTITY_CLASSES, ActionLog, Currency, Dictionary, DictionaryEntry, CustomFieldDef, CustomFieldValue],
      pool: { min: 0, max: 6 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  function newScope(): Scope {
    return { tenantId: randomUUID(), organizationId: randomUUID() }
  }

  function lookup() {
    return createSalesDocumentLookupService({ em: orm.em.fork() })
  }

  function buildCtx(scope: Scope): CommandRuntimeContext {
    const em = orm.em.fork()
    const calculation = new DefaultSalesCalculationService(null)
    const recordingCalculation = {
      calculateLine: calculation.calculateLine.bind(calculation),
      async calculateDocumentTotals(...args: Parameters<DefaultSalesCalculationService['calculateDocumentTotals']>) {
        const result = await calculation.calculateDocumentTotals(...args)
        lastTotals = result.totals
        return result
      },
    }
    const actorUserId = randomUUID()
    const grantedFeatures = new Set(['sales.orders.manage', 'sales.quotes.manage', 'sales.payments.manage'])
    const allowsReplay = async (
      userId: string,
      required: readonly string[],
      checkScope?: { tenantId?: string | null; organizationId?: string | null },
    ) => (
      userId === actorUserId
      && checkScope?.tenantId === scope.tenantId
      && checkScope?.organizationId === scope.organizationId
      && required.every((feature) => grantedFeatures.has(feature))
    )
    const container = createContainer()
    container.register({
      em: asValue(em),
      dataEngine: asValue({
        markOrmEntityChange: () => undefined,
        flushOrmEntityChanges: async () => undefined,
      }),
      actionLogService: asValue(new ActionLogService(em)),
      rbacService: asValue({
        userHasAllFeatures: allowsReplay,
        userHasAllFeaturesWithEntityManager: async (
          _em: unknown,
          userId: string,
          required: readonly string[],
          checkScope?: { tenantId?: string | null; organizationId?: string | null },
        ) => allowsReplay(userId, required, checkScope),
      }),
      currencyPrecisionService: asValue(new CurrencyPrecisionService(em)),
      salesCalculationService: asValue(recordingCalculation),
      salesDocumentNumberGenerator: asValue({
        generate: async ({ kind }: { kind: string }) => ({ number: `${kind.toUpperCase()}-${randomUUID()}` }),
      }),
    })
    return {
      container,
      auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    } as CommandRuntimeContext
  }

  async function seedStatuses(scope: Scope, values: string[]): Promise<Record<string, string>> {
    const em = orm.em.fork()
    const dictionary = em.create(Dictionary, { ...scope, key: 'sales.order_status', name: 'Order status' }, { partial: true })
    const entries = values.map((value) =>
      em.create(DictionaryEntry, { ...scope, dictionary, value, normalizedValue: value, label: value }, { partial: true }),
    )
    await em.flush()
    return Object.fromEntries(entries.map((entry) => [entry.value, entry.id]))
  }

  const LINES = [
    { cartLineId: 'cart-line-a', quantity: 2, unitPriceNet: '10.10', unitPriceGross: '12.4230' },
    { cartLineId: null, quantity: 1, unitPriceNet: '5', unitPriceGross: '6.15' },
    { cartLineId: 'cart-line-c', quantity: 3, unitPriceNet: '0.333', unitPriceGross: '0.40959' },
  ]

  function lineInputs() {
    return LINES.map((line) => ({
      name: `Item ${line.cartLineId ?? 'plain'}`,
      kind: 'product',
      currencyCode: 'USD',
      quantity: line.quantity,
      unitPriceNet: line.unitPriceNet,
      unitPriceGross: line.unitPriceGross,
      taxRate: 23,
      metadata: line.cartLineId ? { cartLineId: line.cartLineId, source: 'checkout' } : { source: 'staff' },
    }))
  }

  async function createOrder(bus: CommandBus, scope: Scope, input: Record<string, unknown>): Promise<string> {
    const { result } = await bus.execute<Record<string, unknown>, { orderId: string }>('sales.orders.create', {
      input: { ...scope, currencyCode: 'USD', lines: lineInputs(), ...input },
      ctx: buildCtx(scope),
    })
    return result.orderId
  }

  async function createQuote(bus: CommandBus, scope: Scope, input: Record<string, unknown>): Promise<string> {
    const { result } = await bus.execute<Record<string, unknown>, { quoteId: string }>('sales.quotes.create', {
      input: { ...scope, currencyCode: 'USD', lines: lineInputs(), ...input },
      ctx: buildCtx(scope),
    })
    return result.quoteId
  }

  function expectTotalsMatchCalculation(document: SalesLookupDocument, fields: string[]) {
    expect(lastTotals).not.toBeNull()
    expect(Object.keys(document.totals).sort()).toEqual([...fields].sort())
    const calculated = lastTotals as Record<string, unknown>
    for (const field of fields) {
      const persisted = parseDecimal(document.totals[field as keyof typeof document.totals])
      const expected = parseDecimal(calculated[`${field}Exact`] ?? calculated[field] ?? '0')
      expect({ field, equal: persisted !== null && expected !== null && persisted.eq(expected) }).toEqual({ field, equal: true })
    }
    expect(parseDecimal(document.totals.grandTotalGrossAmount)?.gt(0)).toBe(true)
  }

  describe('resolveOrderStatusEntryId', () => {
    it('resolves the seeded draft, confirmed and canceled entries', async () => {
      const scope = newScope()
      const ids = await seedStatuses(scope, ['draft', 'confirmed', 'canceled'])
      const service = lookup()
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'draft' })).resolves.toBe(ids.draft)
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'confirmed' })).resolves.toBe(ids.confirmed)
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'canceled' })).resolves.toBe(ids.canceled)
    }, 60_000)

    it('resolves canceled to a cancelled entry when the dictionary has no canceled', async () => {
      const scope = newScope()
      const ids = await seedStatuses(scope, ['draft', 'cancelled'])
      const service = lookup()
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'canceled' })).resolves.toBe(ids.cancelled)
      await expect(service.resolveOrderStatusEntryId({ ...scope, value: 'confirmed' })).resolves.toBeNull()
    }, 60_000)

    it('never uses another organization’s or tenant’s dictionary', async () => {
      const scope = newScope()
      await seedStatuses(scope, ['draft', 'confirmed', 'canceled'])
      const service = lookup()
      for (const other of [
        { tenantId: scope.tenantId, organizationId: randomUUID() },
        { tenantId: randomUUID(), organizationId: scope.organizationId },
      ]) {
        await expect(service.resolveOrderStatusEntryId({ ...other, value: 'draft' })).resolves.toBeNull()
        await expect(service.resolveOrderStatusEntryId({ ...other, value: 'canceled' })).resolves.toBeNull()
      }
    }, 60_000)
  })

  describe('documents by external reference', () => {
    it('reads back an order created by sales.orders.create', async () => {
      const scope = newScope()
      const statuses = await seedStatuses(scope, ['draft'])
      const bus = new CommandBus()
      const externalReference = `checkout:${randomUUID()}:1`
      const orderId = await createOrder(bus, scope, { externalReference, statusEntryId: statuses.draft })
      const persisted = await orm.em.fork().findOneOrFail(SalesOrder, { id: orderId })

      const document = await lookup().findOrderByExternalReference({ ...scope, externalReference: `  ${externalReference} ` })

      expect(document).toMatchObject({
        id: orderId,
        number: persisted.orderNumber,
        statusValue: 'draft',
        currencyCode: 'USD',
      })
      expect(document!.lines.map((line) => line.cartLineId)).toEqual(['cart-line-a', null, 'cart-line-c'])
      expect(new Set(document!.lines.map((line) => line.id)).size).toBe(3)
      const [firstLine, plainLine, lastLine] = document!.lines
      expectTotalsMatchCalculation(document!, [
        'subtotalNetAmount',
        'subtotalGrossAmount',
        'discountTotalAmount',
        'taxTotalAmount',
        'shippingNetAmount',
        'shippingGrossAmount',
        'surchargeTotalAmount',
        'grandTotalNetAmount',
        'grandTotalGrossAmount',
        'paidTotalAmount',
        'refundedTotalAmount',
        'outstandingAmount',
      ])

      await orm.em.fork().nativeUpdate(SalesOrderLine, { id: plainLine.id }, { deletedAt: new Date() })
      const withoutDeletedLine = await lookup().findOrderByExternalReference({ ...scope, externalReference })
      expect(withoutDeletedLine!.lines).toEqual([firstLine, lastLine])
    }, 60_000)

    it('reads back a quote created by sales.quotes.create', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const externalReference = `checkout:${randomUUID()}:1`
      const quoteId = await createQuote(bus, scope, { externalReference })
      const persisted = await orm.em.fork().findOneOrFail(SalesQuote, { id: quoteId })

      const document = await lookup().findQuoteByExternalReference({ ...scope, externalReference })

      expect(document).toMatchObject({
        id: quoteId,
        number: persisted.quoteNumber,
        statusValue: persisted.status ?? null,
        currencyCode: 'USD',
      })
      expect(document!.lines.map((line) => line.cartLineId)).toEqual(['cart-line-a', null, 'cart-line-c'])
      expectTotalsMatchCalculation(document!, [
        'subtotalNetAmount',
        'subtotalGrossAmount',
        'discountTotalAmount',
        'taxTotalAmount',
        'grandTotalNetAmount',
        'grandTotalGrossAmount',
      ])
      await expect(lookup().findOrderByExternalReference({ ...scope, externalReference })).resolves.toBeNull()
    }, 60_000)

    it('never returns a soft-deleted document', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const externalReference = `checkout:${randomUUID()}:1`
      const orderId = await createOrder(bus, scope, { externalReference })
      const quoteId = await createQuote(bus, scope, { externalReference })
      const service = lookup()
      await expect(service.findOrderByExternalReference({ ...scope, externalReference })).resolves.toMatchObject({ id: orderId })

      await orm.em.fork().nativeUpdate(SalesOrder, { id: orderId }, { deletedAt: new Date() })
      await orm.em.fork().nativeUpdate(SalesQuote, { id: quoteId }, { deletedAt: new Date() })

      await expect(service.findOrderByExternalReference({ ...scope, externalReference })).resolves.toBeNull()
      await expect(service.findQuoteByExternalReference({ ...scope, externalReference })).resolves.toBeNull()
    }, 60_000)

    it('returns the newest of two live orders on one reference', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const externalReference = `checkout:${randomUUID()}:1`
      const olderId = await createOrder(bus, scope, { externalReference })
      const newerId = await createOrder(bus, scope, { externalReference })
      await orm.em.fork().nativeUpdate(SalesOrder, { id: olderId }, { createdAt: new Date(Date.now() - 60_000) })

      await expect(lookup().findOrderByExternalReference({ ...scope, externalReference })).resolves.toMatchObject({ id: newerId })
    }, 60_000)

    it('answers null for the same reference read from another organization or tenant', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const externalReference = `checkout:${randomUUID()}:1`
      await createOrder(bus, scope, { externalReference })
      await createQuote(bus, scope, { externalReference })
      const service = lookup()
      for (const other of [
        { tenantId: scope.tenantId, organizationId: randomUUID() },
        { tenantId: randomUUID(), organizationId: scope.organizationId },
      ]) {
        await expect(service.findOrderByExternalReference({ ...other, externalReference })).resolves.toBeNull()
        await expect(service.findQuoteByExternalReference({ ...other, externalReference })).resolves.toBeNull()
      }
    }, 60_000)
  })

  describe('findPaymentByOperationKey', () => {
    async function seedOrder(scope?: Scope): Promise<{ scope: Scope; orderId: string }> {
      const em = orm.em.fork()
      const resolvedScope = scope ?? newScope()
      if (!scope) {
        em.create(Currency, {
          ...resolvedScope,
          code: 'USD',
          name: 'US Dollar',
          decimalPlaces: 2,
          symbol: '$',
          isBase: true,
          isActive: true,
        }, { partial: true })
      }
      const order = em.create(SalesOrder, {
        ...resolvedScope,
        orderNumber: `SA4A-${randomUUID()}`,
        currencyCode: 'USD',
        status: 'confirmed',
        grandTotalNetAmount: '100',
        grandTotalGrossAmount: '123.45',
        subtotalNetAmount: '100',
        subtotalGrossAmount: '123.45',
        outstandingAmount: '123.45',
      }, { partial: true })
      await em.flush()
      return { scope: resolvedScope, orderId: order.id }
    }

    async function createPayment(bus: CommandBus, scope: Scope, orderId: string, input: Record<string, unknown>) {
      return bus.execute<Record<string, unknown>, PaymentResult>('sales.payments.create', {
        input: { orderId, ...scope, amount: '25.00', currencyCode: 'USD', ...input },
        ctx: buildCtx(scope),
      })
    }

    async function redo(bus: CommandBus, scope: Scope, logId: string) {
      const log = await orm.em.fork().findOneOrFail(ActionLog, { id: logId })
      return bus.execute(log.commandId, {
        input: (log.commandPayload as { __redoInput?: unknown } | null)?.__redoInput ?? {},
        ctx: buildCtx(scope),
        redoLogEntry: log,
      })
    }

    it('follows a keyed payment through create, undo, redo and delete, agreeing with sales.payments.create', async () => {
      const { scope, orderId } = await seedOrder()
      const bus = new CommandBus()
      const operationKey = `checkout:${randomUUID()}:payment`
      const service = lookup()
      const read = (key = operationKey) => service.findPaymentByOperationKey({ ...scope, orderId, operationKey: key })

      await expect(read()).resolves.toBeNull()
      const { result, logEntry } = await createPayment(bus, scope, orderId, { operationKey })
      await expect(read()).resolves.toEqual({ paymentId: result.paymentId, state: 'live' })
      await expect(read(`  ${operationKey}  `)).resolves.toEqual({ paymentId: result.paymentId, state: 'live' })
      await expect(createPayment(bus, scope, orderId, { operationKey })).resolves.toMatchObject({
        result: { paymentId: result.paymentId, duplicate: true },
      })

      await bus.undo(logEntry!.undoToken!, buildCtx(scope))
      await expect(read()).resolves.toEqual({ paymentId: result.paymentId, state: 'removed' })
      await expect(createPayment(bus, scope, orderId, { operationKey })).rejects.toMatchObject({
        status: 409,
        body: { code: 'payment_operation_key_retired' },
      })
      await expect(read()).resolves.toEqual({ paymentId: result.paymentId, state: 'removed' })

      await redo(bus, scope, logEntry!.id!)
      await expect(read()).resolves.toEqual({ paymentId: result.paymentId, state: 'live' })

      await bus.execute('sales.payments.delete', { input: { id: result.paymentId, ...scope }, ctx: buildCtx(scope) })
      await expect(read()).resolves.toEqual({ paymentId: result.paymentId, state: 'removed' })
      await expect(createPayment(bus, scope, orderId, { operationKey })).rejects.toMatchObject({
        status: 409,
        body: { code: 'payment_operation_key_retired' },
      })
    }, 90_000)

    it('answers null for the same key on another order until it is created there', async () => {
      const first = await seedOrder()
      const second = await seedOrder(first.scope)
      const bus = new CommandBus()
      const operationKey = `checkout:${randomUUID()}:payment`
      const service = lookup()
      await createPayment(bus, first.scope, first.orderId, { operationKey })

      await expect(service.findPaymentByOperationKey({ ...first.scope, orderId: second.orderId, operationKey })).resolves.toBeNull()
      const created = await createPayment(bus, first.scope, second.orderId, { operationKey })
      expect(created.result.duplicate).toBeUndefined()
      await expect(service.findPaymentByOperationKey({ ...first.scope, orderId: second.orderId, operationKey }))
        .resolves.toEqual({ paymentId: created.result.paymentId, state: 'live' })
    }, 60_000)

    it('answers null from another organization or tenant', async () => {
      const { scope, orderId } = await seedOrder()
      const bus = new CommandBus()
      const operationKey = `checkout:${randomUUID()}:payment`
      await createPayment(bus, scope, orderId, { operationKey })
      const service = lookup()
      await expect(service.findPaymentByOperationKey({ tenantId: scope.tenantId, organizationId: randomUUID(), orderId, operationKey }))
        .resolves.toBeNull()
      await expect(service.findPaymentByOperationKey({ tenantId: randomUUID(), organizationId: scope.organizationId, orderId, operationKey }))
        .resolves.toBeNull()
    }, 60_000)

    it('never reports an unkeyed payment, whatever its reference', async () => {
      const { scope, orderId } = await seedOrder()
      const bus = new CommandBus()
      await createPayment(bus, scope, orderId, { paymentReference: 'gw-1' })
      const service = lookup()
      await expect(service.findPaymentByOperationKey({ ...scope, orderId, operationKey: 'gw-1' })).resolves.toBeNull()
    }, 60_000)
  })

  describe('findDocumentByCreationKey', () => {
    it('follows a keyed order through create, delete, undo and retirement, agreeing with sales.orders.create', async () => {
      const scope = newScope()
      const statuses = await seedStatuses(scope, ['draft'])
      const bus = new CommandBus()
      const creationKey = `checkout:${randomUUID()}:1`
      const service = lookup()
      const read = (key = creationKey) => service.findDocumentByCreationKey({ ...scope, creationKey: key })

      await expect(read()).resolves.toBeNull()
      const orderId = await createOrder(bus, scope, { creationKey, statusEntryId: statuses.draft })
      const persisted = await orm.em.fork().findOneOrFail(SalesOrder, { id: orderId })
      const created = await read(`  ${creationKey} `)
      expect(created).toMatchObject({
        documentKind: 'order',
        state: 'created',
        document: { id: orderId, number: persisted.orderNumber, statusValue: 'draft', currencyCode: 'USD' },
      })
      expect(created!.document!.lines.map((line) => line.cartLineId)).toEqual(['cart-line-a', null, 'cart-line-c'])

      const removal = await bus.execute('sales.orders.delete', { input: { body: { id: orderId } }, ctx: buildCtx(scope) })
      await expect(read()).resolves.toEqual({ documentKind: 'order', state: 'removed', document: null })
      await bus.undo(removal.logEntry!.undoToken!, buildCtx(scope))
      await expect(read()).resolves.toMatchObject({ documentKind: 'order', state: 'created', document: { id: orderId } })

      await bus.execute('sales.orders.delete', { input: { body: { id: orderId } }, ctx: buildCtx(scope) })
      await bus.execute('sales.documents.retire_creation_key', {
        input: { ...scope, creationKey, documentKind: 'order' },
        ctx: buildCtx(scope),
      })
      await expect(read()).resolves.toEqual({ documentKind: 'order', state: 'retired', document: null })
    }, 90_000)

    it('reads a keyed quote, a never-used key and the key from another organization or tenant', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const creationKey = `checkout:${randomUUID()}:1`
      const quoteId = await createQuote(bus, scope, { creationKey })
      const service = lookup()

      await expect(service.findDocumentByCreationKey({ ...scope, creationKey })).resolves.toMatchObject({
        documentKind: 'quote',
        state: 'created',
        document: { id: quoteId },
      })
      await expect(service.findDocumentByCreationKey({ ...scope, creationKey: `${creationKey}:other` })).resolves.toBeNull()
      await expect(service.findDocumentByCreationKey({ tenantId: scope.tenantId, organizationId: randomUUID(), creationKey }))
        .resolves.toBeNull()
      await expect(service.findDocumentByCreationKey({ tenantId: randomUUID(), organizationId: scope.organizationId, creationKey }))
        .resolves.toBeNull()
    }, 60_000)
  })
})
