/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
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
import * as salesEntities from '../../data/entities'
import { SalesOrder, SalesPayment, SalesPaymentOperationKey } from '../../data/entities'
import '../payments'
import '../documents'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const createForFeatureMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: (...args: unknown[]) => createForFeatureMock(...args) }),
}))

jest.mock('../../events', () => ({
  emitSalesEvent: async () => undefined,
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)

const CONCURRENCY = 10

type Scope = { tenantId: string; organizationId: string }
type CreateResult = { paymentId: string; duplicate?: boolean; orderTotals?: Record<string, unknown> }

/**
 * The opt-in payment operation key against real PostgreSQL and the real command bus
 * (checkout spec §16 "Payment operation key compatibility (R28)" and "Fencing after
 * takeover"): the unique indexes enforce one payment per (order, key), and the
 * never-deleted ledger keeps a key retired through undo, redo and delete.
 */
describeWithPostgres('sales.payments.create operation key against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_payment_operation_key', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_payment_operation_key',
      user: 'postgres',
      password,
      entities: [...SALES_ENTITY_CLASSES, ActionLog, Currency, Dictionary, DictionaryEntry, CustomFieldDef, CustomFieldValue],
      // One connection per concurrent create: a create must never need a second
      // pooled connection while it holds or waits for the order row lock.
      pool: { min: 0, max: CONCURRENCY },
      driverOptions: { connectionTimeoutMillis: 10_000 },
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

  beforeEach(() => {
    createForFeatureMock.mockClear()
  })

  async function seedOrder(scope?: Scope): Promise<{ scope: Scope; orderId: string }> {
    const em = orm.em.fork()
    const resolvedScope = scope ?? { tenantId: randomUUID(), organizationId: randomUUID() }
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
      orderNumber: `SA2B-${randomUUID()}`,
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

  function buildCtx(scope: Scope): CommandRuntimeContext {
    const em = orm.em.fork()
    const actorUserId = randomUUID()
    const grantedFeatures = new Set(['sales.payments.manage', 'sales.orders.manage'])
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
      dataEngine: asValue({ markOrmEntityChange: () => undefined }),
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
    })
    return {
      container,
      auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    } as CommandRuntimeContext
  }

  async function createPayment(bus: CommandBus, scope: Scope, orderId: string, input: Record<string, unknown>) {
    return bus.execute<Record<string, unknown>, CreateResult>('sales.payments.create', {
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

  async function payments(orderId: string) {
    return orm.em.fork().find(SalesPayment, { order: orderId }, { orderBy: { createdAt: 'asc' } })
  }

  async function ledger(orderId: string) {
    return orm.em.fork().find(SalesPaymentOperationKey, { orderId })
  }

  async function paidTotal(orderId: string): Promise<string | null | undefined> {
    return (await orm.em.fork().findOne(SalesOrder, { id: orderId }))?.paidTotalAmount
  }

  it(`records ${CONCURRENCY} parallel creates with one key on one order as one payment`, async () => {
    const { scope, orderId } = await seedOrder()
    const bus = new CommandBus()
    const operationKey = `checkout:${randomUUID()}:payment`

    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, () => createPayment(bus, scope, orderId, { operationKey, paymentReference: 'gw-1' })),
    )

    const rows = await payments(orderId)
    expect(rows).toHaveLength(1)
    expect(rows[0].operationKey).toBe(operationKey)
    const ids = new Set(results.map(({ result }) => result.paymentId))
    expect(ids).toEqual(new Set([rows[0].id]))
    const created = results.filter(({ result }) => !result.duplicate)
    const replays = results.filter(({ result }) => result.duplicate === true)
    expect(created).toHaveLength(1)
    expect(replays).toHaveLength(CONCURRENCY - 1)
    expect(replays.every(({ logEntry }) => !logEntry)).toBe(true)
    expect(created[0].logEntry?.undoToken).toBeTruthy()
    expect(created[0].result.orderTotals).toMatchObject({
      paidTotalAmountExact: '25',
      refundedTotalAmountExact: '0',
      outstandingAmountExact: '98.45',
    })
    expect(Number(await paidTotal(orderId))).toBe(25)
    expect(createForFeatureMock).toHaveBeenCalledTimes(1)

    const [entry] = await ledger(orderId)
    expect(entry).toMatchObject({
      ...scope,
      orderId,
      operationKey,
      paymentId: rows[0].id,
      amount: { amount: '25', currencyCode: 'USD', currencyDecimalPlaces: 2 },
    })
    const audit = await orm.em.fork().find(ActionLog, { resourceKind: 'sales.payment', parentResourceId: orderId })
    expect(audit).toHaveLength(1)
  }, 120_000)

  it('keeps a key independent per order and refuses another amount under the same key', async () => {
    const first = await seedOrder()
    const second = await seedOrder(first.scope)
    const bus = new CommandBus()
    const operationKey = `checkout:${randomUUID()}:payment`

    const a = await createPayment(bus, first.scope, first.orderId, { operationKey })
    const b = await createPayment(bus, first.scope, second.orderId, { operationKey })
    expect(a.result.paymentId).not.toBe(b.result.paymentId)
    expect(b.result.duplicate).toBeUndefined()
    expect(await ledger(second.orderId)).toHaveLength(1)

    await expect(createPayment(bus, first.scope, first.orderId, { operationKey, amount: '26' })).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_operation_key_conflict' },
    })
    expect(await payments(first.orderId)).toHaveLength(1)
  }, 60_000)

  it('keeps a key retired after undo of the create, and redo restores the original payment', async () => {
    const { scope, orderId } = await seedOrder()
    const bus = new CommandBus()
    const operationKey = `checkout:${randomUUID()}:payment`
    const { result, logEntry } = await createPayment(bus, scope, orderId, { operationKey })

    await bus.undo(logEntry!.undoToken!, buildCtx(scope))
    expect(await payments(orderId)).toHaveLength(0)
    expect(await ledger(orderId)).toEqual([expect.objectContaining({ operationKey, paymentId: null })])
    expect(Number(await paidTotal(orderId))).toBe(0)

    await expect(createPayment(bus, scope, orderId, { operationKey })).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_operation_key_retired' },
    })
    expect(await payments(orderId)).toHaveLength(0)

    await redo(bus, scope, logEntry!.id!)
    const restored = await payments(orderId)
    expect(restored.map((row) => ({ id: row.id, operationKey: row.operationKey }))).toEqual([{ id: result.paymentId, operationKey }])
    expect(await ledger(orderId)).toEqual([expect.objectContaining({ operationKey, paymentId: result.paymentId })])
    expect(Number(await paidTotal(orderId))).toBe(25)
  }, 60_000)

  it('keeps a key retired after sales.payments.delete, and its undo re-links the restored payment', async () => {
    const { scope, orderId } = await seedOrder()
    const bus = new CommandBus()
    const operationKey = `checkout:${randomUUID()}:payment`
    const { result } = await createPayment(bus, scope, orderId, { operationKey })

    const removal = await bus.execute('sales.payments.delete', {
      input: { id: result.paymentId, ...scope },
      ctx: buildCtx(scope),
    })
    expect(await payments(orderId)).toHaveLength(0)
    expect(await ledger(orderId)).toEqual([expect.objectContaining({ paymentId: null })])
    await expect(createPayment(bus, scope, orderId, { operationKey })).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_operation_key_retired' },
    })

    await bus.undo(removal.logEntry!.undoToken!, buildCtx(scope))
    expect((await payments(orderId)).map((row) => ({ id: row.id, operationKey: row.operationKey }))).toEqual([
      { id: result.paymentId, operationKey },
    ])
    expect(await ledger(orderId)).toEqual([expect.objectContaining({ paymentId: result.paymentId })])
    await expect(createPayment(bus, scope, orderId, { operationKey })).resolves.toMatchObject({
      result: { paymentId: result.paymentId, duplicate: true },
    })
  }, 60_000)

  it('keeps a key retired while sales.orders.delete has removed the order, and its undo re-links it', async () => {
    const { scope, orderId } = await seedOrder()
    const bus = new CommandBus()
    const operationKey = `checkout:${randomUUID()}:payment`
    const { result } = await createPayment(bus, scope, orderId, { operationKey })

    const removal = await bus.execute('sales.orders.delete', {
      input: { body: { id: orderId } },
      ctx: buildCtx(scope),
    })
    expect(await orm.em.fork().findOne(SalesOrder, { id: orderId })).toBeNull()
    expect(await payments(orderId)).toHaveLength(0)
    expect(await ledger(orderId)).toEqual([expect.objectContaining({ operationKey, paymentId: null })])

    await bus.undo(removal.logEntry!.undoToken!, buildCtx(scope))
    expect((await payments(orderId)).map((row) => ({ id: row.id, operationKey: row.operationKey }))).toEqual([
      { id: result.paymentId, operationKey },
    ])
    expect(await ledger(orderId)).toEqual([expect.objectContaining({ paymentId: result.paymentId })])
  }, 60_000)

  it('undoes an order edit on an order that carries a keyed payment and keeps the key linked', async () => {
    const { scope, orderId } = await seedOrder()
    const bus = new CommandBus()
    const operationKey = `checkout:${randomUUID()}:payment`
    const { result } = await createPayment(bus, scope, orderId, { operationKey })

    const edit = await bus.execute('sales.orders.update', {
      input: { id: orderId, comments: 'edited after the payment' },
      ctx: buildCtx(scope),
    })
    await bus.undo(edit.logEntry!.undoToken!, buildCtx(scope))

    expect((await orm.em.fork().findOne(SalesOrder, { id: orderId }))?.comments ?? null).toBeNull()
    expect((await payments(orderId)).map((row) => ({ id: row.id, operationKey: row.operationKey }))).toEqual([
      { id: result.paymentId, operationKey },
    ])
    expect(await ledger(orderId)).toEqual([expect.objectContaining({ operationKey, paymentId: result.paymentId })])
  }, 60_000)

  it('keeps a keyed payment moved to another order answerable: a conflict on the target and a re-link after delete and undo', async () => {
    const source = await seedOrder()
    const target = await seedOrder(source.scope)
    const { scope } = source
    const bus = new CommandBus()
    const operationKey = `checkout:${randomUUID()}:payment`
    const { result } = await createPayment(bus, scope, source.orderId, { operationKey })

    await bus.execute('sales.payments.update', {
      input: { id: result.paymentId, orderId: target.orderId, ...scope },
      ctx: buildCtx(scope),
    })
    expect((await payments(target.orderId)).map((row) => row.operationKey)).toEqual([operationKey])
    expect(await ledger(source.orderId)).toEqual([expect.objectContaining({ paymentId: result.paymentId })])

    await expect(createPayment(bus, scope, target.orderId, { operationKey })).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_operation_key_conflict' },
    })
    expect(await payments(target.orderId)).toHaveLength(1)

    const removal = await bus.execute('sales.payments.delete', {
      input: { id: result.paymentId, ...scope },
      ctx: buildCtx(scope),
    })
    expect(await ledger(source.orderId)).toEqual([expect.objectContaining({ paymentId: null })])
    await bus.undo(removal.logEntry!.undoToken!, buildCtx(scope))
    expect((await payments(target.orderId)).map((row) => row.id)).toEqual([result.paymentId])
    expect(await ledger(source.orderId)).toEqual([expect.objectContaining({ paymentId: result.paymentId })])
  }, 60_000)

  it('restores a moved payment without reviving another order’s retired copy of the key', async () => {
    const source = await seedOrder()
    const target = await seedOrder(source.scope)
    const { scope } = source
    const bus = new CommandBus()
    const operationKey = `shared:${randomUUID()}`
    const sourcePayment = await createPayment(bus, scope, source.orderId, { operationKey })
    const targetPayment = await createPayment(bus, scope, target.orderId, { operationKey })

    await bus.execute('sales.payments.delete', {
      input: { id: targetPayment.result.paymentId, ...scope },
      ctx: buildCtx(scope),
    })
    await bus.execute('sales.payments.update', {
      input: { id: sourcePayment.result.paymentId, orderId: target.orderId, ...scope },
      ctx: buildCtx(scope),
    })
    const removal = await bus.execute('sales.payments.delete', {
      input: { id: sourcePayment.result.paymentId, ...scope },
      ctx: buildCtx(scope),
    })
    await bus.undo(removal.logEntry!.undoToken!, buildCtx(scope))

    expect(await ledger(source.orderId)).toEqual([
      expect.objectContaining({ paymentId: sourcePayment.result.paymentId }),
    ])
    expect(await ledger(target.orderId)).toEqual([
      expect.objectContaining({ paymentId: null }),
    ])
    const replay = await createPayment(bus, scope, source.orderId, { operationKey })
    expect(replay.result).toMatchObject({ paymentId: sourcePayment.result.paymentId, duplicate: true })
    await expect(createPayment(bus, scope, target.orderId, { operationKey })).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_operation_key_retired' },
    })
  }, 60_000)

  it('leaves unkeyed payments as before: a repeated reference makes two rows, no ledger rows, and undo, redo and delete work', async () => {
    const { scope, orderId } = await seedOrder()
    const bus = new CommandBus()

    const first = await createPayment(bus, scope, orderId, { paymentReference: 'INV-1', amount: '10' })
    const second = await createPayment(bus, scope, orderId, { paymentReference: 'INV-1', amount: '10' })
    expect(first.result.paymentId).not.toBe(second.result.paymentId)
    expect(first.result.duplicate).toBeUndefined()
    expect(second.result.duplicate).toBeUndefined()
    expect((await payments(orderId)).map((row) => row.paymentReference)).toEqual(['INV-1', 'INV-1'])
    expect(createForFeatureMock).toHaveBeenCalledTimes(2)

    await bus.undo(second.logEntry!.undoToken!, buildCtx(scope))
    expect(await payments(orderId)).toHaveLength(1)
    await redo(bus, scope, second.logEntry!.id!)
    expect((await payments(orderId)).map((row) => row.id).sort()).toEqual([first.result.paymentId, second.result.paymentId].sort())

    await bus.execute('sales.payments.delete', { input: { id: first.result.paymentId, ...scope }, ctx: buildCtx(scope) })
    expect((await payments(orderId)).map((row) => row.id)).toEqual([second.result.paymentId])
    expect(Number(await paidTotal(orderId))).toBe(10)
    expect(await ledger(orderId)).toEqual([])
    expect((await payments(orderId)).every((row) => row.operationKey === null)).toBe(true)
  }, 60_000)
})
