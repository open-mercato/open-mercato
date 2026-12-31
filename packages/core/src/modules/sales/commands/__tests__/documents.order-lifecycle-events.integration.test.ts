/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import * as salesEntities from '../../data/entities'
import { SalesOrder } from '../../data/entities'
import '../documents'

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

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)

type Scope = { tenantId: string; organizationId: string }

describeWithPostgres('sales order lifecycle events and the update hook against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_lifecycle', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_lifecycle',
      user: 'postgres',
      password,
      entities: [...SALES_ENTITY_CLASSES, ActionLog, Dictionary, DictionaryEntry, CustomFieldDef, CustomFieldValue],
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

  beforeEach(() => {
    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
  })

  async function seed(): Promise<{ scope: Scope; orderId: string; confirmedId: string; canceledId: string }> {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const dictionary = em.create(Dictionary, {
      ...scope,
      key: 'sales.order_status',
      name: 'Order status',
    }, { partial: true })
    const entry = (value: string) => em.create(DictionaryEntry, {
      ...scope,
      dictionary,
      value,
      normalizedValue: value,
      label: value,
    }, { partial: true })
    const confirmed = entry('confirmed')
    const canceled = entry('canceled')
    const order = em.create(SalesOrder, {
      ...scope,
      orderNumber: `SA2A-${randomUUID()}`,
      currencyCode: 'USD',
      status: 'confirmed',
      statusEntryId: confirmed.id,
      grandTotalNetAmount: '100',
      grandTotalGrossAmount: '123',
      subtotalNetAmount: '100',
      subtotalGrossAmount: '123',
      outstandingAmount: '123',
    }, { partial: true })
    await em.flush()
    return { scope, orderId: order.id, confirmedId: confirmed.id, canceledId: canceled.id }
  }

  function buildCtx(scope: Scope, actorUserId: string, beforeTransactionalWrite?: CommandRuntimeContext['beforeTransactionalWrite']): CommandRuntimeContext {
    const em = orm.em.fork()
    const grantedFeatures = new Set(['sales.orders.manage'])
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
    })
    return {
      container,
      auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
      ...(beforeTransactionalWrite ? { beforeTransactionalWrite } : {}),
    } as CommandRuntimeContext
  }

  async function readOrder(orderId: string) {
    const reader: EntityManager = orm.em.fork()
    return reader.findOne(SalesOrder, { id: orderId })
  }

  function emitted(): Array<{ id: string; status: unknown; previousStatus: unknown; options: unknown }> {
    return emitSalesEventMock.mock.calls.map((call) => {
      const payload = call[1] as Record<string, unknown>
      return { id: call[0] as string, status: payload.status, previousStatus: payload.previousStatus, options: call[2] }
    })
  }

  it('runs a caller hook while the order row is locked and before the status write', async () => {
    const { scope, orderId, canceledId } = await seed()
    const bus = new CommandBus()
    const observed: Array<{ lockError: string | null; committedStatus: string | null }> = []
    const hook: CommandRuntimeContext['beforeTransactionalWrite'] = async () => {
      const outside = orm.em.fork()
      let lockError: string | null = null
      try {
        await outside.getConnection().execute('select id from sales_orders where id = ? for update nowait', [orderId])
      } catch (error) {
        lockError = (error as { code?: string }).code ?? String(error)
      }
      const [row] = await outside.getConnection().execute<{ status: string | null }[]>('select status from sales_orders where id = ?', [orderId])
      observed.push({ lockError, committedStatus: row?.status ?? null })
    }

    await bus.execute('sales.orders.update', {
      input: { id: orderId, statusEntryId: canceledId },
      ctx: buildCtx(scope, randomUUID(), hook),
    })

    expect(observed).toEqual([{ lockError: '55P03', committedStatus: 'confirmed' }])
    expect((await readOrder(orderId))?.status).toBe('canceled')
    expect(emitted()).toEqual([
      {
        id: 'sales.order.cancelled',
        status: 'canceled',
        previousStatus: 'confirmed',
        options: { persistent: true, ...scope },
      },
    ])
  }, 60_000)

  it('rolls the whole update back when the hook rejects', async () => {
    const { scope, orderId, canceledId } = await seed()
    const before = await readOrder(orderId)
    const bus = new CommandBus()
    const refusal = new Error('[internal] precondition no longer holds')

    await expect(bus.execute('sales.orders.update', {
      input: { id: orderId, statusEntryId: canceledId, comments: 'must not persist' },
      ctx: buildCtx(scope, randomUUID(), async () => {
        throw refusal
      }),
    })).rejects.toBe(refusal)

    const after = await readOrder(orderId)
    expect(after).toMatchObject({
      status: 'confirmed',
      comments: before?.comments ?? null,
      grandTotalNetAmount: before?.grandTotalNetAmount,
      grandTotalGrossAmount: before?.grandTotalGrossAmount,
      outstandingAmount: before?.outstandingAmount,
    })
    expect(after?.updatedAt?.getTime()).toBe(before?.updatedAt?.getTime())
    expect(emitSalesEventMock).not.toHaveBeenCalled()
  }, 60_000)

  it('emits the lifecycle events of cancel, undo, delete and undo in order', async () => {
    const { scope, orderId, canceledId } = await seed()
    const actorUserId = randomUUID()
    const bus = new CommandBus()
    const trusted = { persistent: true, ...scope }

    const cancel = await bus.execute('sales.orders.update', {
      input: { id: orderId, statusEntryId: canceledId },
      ctx: buildCtx(scope, actorUserId),
    })
    expect((await readOrder(orderId))?.status).toBe('canceled')
    await bus.undo(cancel.logEntry!.undoToken!, buildCtx(scope, actorUserId))
    expect((await readOrder(orderId))?.status).toBe('confirmed')

    const remove = await bus.execute('sales.orders.delete', {
      input: { body: { id: orderId } },
      ctx: buildCtx(scope, actorUserId),
    })
    expect(await readOrder(orderId)).toBeNull()
    await bus.undo(remove.logEntry!.undoToken!, buildCtx(scope, actorUserId))
    expect((await readOrder(orderId))?.status).toBe('confirmed')

    expect(emitted()).toEqual([
      { id: 'sales.order.cancelled', status: 'canceled', previousStatus: 'confirmed', options: trusted },
      { id: 'sales.order.revived', status: 'confirmed', previousStatus: 'canceled', options: trusted },
      { id: 'sales.order.confirmed', status: 'confirmed', previousStatus: 'canceled', options: trusted },
      { id: 'sales.order.deleted', status: undefined, previousStatus: undefined, options: trusted },
      { id: 'sales.order.revived', status: 'confirmed', previousStatus: null, options: trusted },
      { id: 'sales.order.confirmed', status: 'confirmed', previousStatus: null, options: trusted },
    ])
    for (const call of emitSalesEventMock.mock.calls) {
      expect(call[1]).toMatchObject({ id: orderId, orderId, tenantId: scope.tenantId, organizationId: scope.organizationId })
    }
  }, 90_000)
})
