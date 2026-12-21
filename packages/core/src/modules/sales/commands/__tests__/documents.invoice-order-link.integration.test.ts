import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import * as salesEntities from '../../data/entities'
import { SalesInvoice, SalesInvoiceLine, SalesOrder } from '../../data/entities'
import '../documents'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('sales invoice order relation against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const database = 'sales_invoice_order_link'
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: database, POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: database,
      user: 'postgres',
      password,
      entities: [
        ...Object.values(salesEntities).filter((entity) => typeof entity === 'function'),
        ActionLog,
        CustomFieldValue,
      ],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  async function setup() {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const actorUserId = randomUUID()
    const order = em.create(SalesOrder, { ...scope, orderNumber: randomUUID(), currencyCode: 'USD' }, { partial: true })
    await em.flush()
    const bus = new CommandBus()
    const context = () => {
      const requestEm = orm.em.fork()
      return {
        container: createContainer().register({
          em: asValue(requestEm),
          actionLogService: asValue(new ActionLogService(requestEm)),
          dataEngine: asValue({ markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn() }),
          salesDocumentNumberGenerator: asValue({ generate: async () => ({ number: randomUUID() }) }),
        }),
        auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: [scope.organizationId],
      }
    }
    return { scope, order, bus, context }
  }

  it('creates a linked invoice and retains the relation in update and undo', async () => {
    const { scope, order, bus, context } = await setup()
    const input = { ...scope, orderId: order.id, currencyCode: 'USD' }
    const created = await bus.execute<typeof input, { invoiceId: string }>('sales.invoices.create', { input, ctx: context() })
    const where = { ...scope, id: created.result.invoiceId }
    const read = () => orm.em.fork().findOneOrFail(SalesInvoice, where)
    expect((await read()).order?.id).toBe(order.id)
    const creationLog = await orm.em.fork().findOneOrFail(ActionLog, { id: created.logEntry!.id!, ...scope })
    expect(creationLog.snapshotAfter).toMatchObject({ invoice: { orderId: order.id } })

    const dueDate = new Date('2027-06-07T12:00:00.000Z')
    const updated = await bus.execute('sales.invoices.update', { input: { ...where, dueDate }, ctx: context() })
    expect(await read()).toMatchObject({ dueDate, order: { id: order.id } })
    expect(updated.logEntry?.undoToken).toEqual(expect.any(String))
    await bus.undo(updated.logEntry!.undoToken!, context())
    expect(await read()).toMatchObject({ dueDate: null, order: { id: order.id } })
  })

  it('refuses another delete of an already-deleted invoice', async () => {
    const { scope, order, bus, context } = await setup()
    const em = orm.em.fork()
    const invoice = em.create(SalesInvoice, {
      ...scope, order: em.getReference(SalesOrder, order.id), invoiceNumber: randomUUID(), currencyCode: 'USD',
    }, { partial: true })
    await em.flush()

    const input = { ...scope, id: invoice.id }
    const readInvoice = () => orm.em.fork().findOneOrFail(SalesInvoice, input)
    const countAuditEntries = () => orm.em.fork().count(ActionLog, { ...scope, resourceId: invoice.id })
    await bus.execute('sales.invoices.delete', { input, ctx: context() })
    const deleted = await readInvoice()
    expect(deleted.deletedAt).toBeInstanceOf(Date)
    const auditCount = await countAuditEntries()

    await expect(bus.execute('sales.invoices.delete', { input, ctx: context() })).rejects.toMatchObject({ status: 404 })
    expect(await readInvoice()).toMatchObject({ deletedAt: deleted.deletedAt, updatedAt: deleted.updatedAt })
    expect(await countAuditEntries()).toBe(auditCount)
  })

  it.each(['snapshot', 'legacy envelope'] as const)('restores a soft-deleted linked invoice and its line from the %s', async (storage) => {
    const { scope, order, bus, context } = await setup()
    const em = orm.em.fork()
    const createdAt = new Date('2026-03-15T12:23:34.456Z')
    const invoice = em.create(SalesInvoice, {
      ...scope, order: em.getReference(SalesOrder, order.id), invoiceNumber: randomUUID(), currencyCode: 'USD', createdAt,
    }, { partial: true })
    const line = em.create(SalesInvoiceLine, { ...scope, invoice, currencyCode: 'USD', name: 'Invoice line' }, { partial: true })
    await em.flush()
    const where = { ...scope, id: invoice.id }
    const deleted = await bus.execute('sales.invoices.delete', { input: where, ctx: context() })
    expect((await orm.em.fork().findOneOrFail(SalesInvoice, where)).deletedAt).toBeInstanceOf(Date)
    expect(deleted.logEntry?.undoToken).toEqual(expect.any(String))
    if (storage === 'legacy envelope') {
      const writer = orm.em.fork()
      const log = await writer.findOneOrFail(ActionLog, { ...scope, id: deleted.logEntry!.id! })
      log.commandPayload = { ...(log.commandPayload ?? {}), undo: { before: log.snapshotBefore } }
      log.snapshotBefore = null
      await writer.flush()
    }

    await bus.undo(deleted.logEntry!.undoToken!, context())
    const reader = orm.em.fork()
    expect(await reader.findOneOrFail(SalesInvoice, where)).toMatchObject({
      deletedAt: null, createdAt, order: { id: order.id }, invoiceNumber: invoice.invoiceNumber,
    })
    expect(await reader.find(SalesInvoiceLine, { invoice: invoice.id, ...scope })).toEqual([
      expect.objectContaining({ id: line.id, name: 'Invoice line' }),
    ])
    expect(await reader.findOneOrFail(ActionLog, { ...scope, id: deleted.logEntry!.id! })).toMatchObject({
      executionState: 'undone', undoToken: null,
    })
  })
})
