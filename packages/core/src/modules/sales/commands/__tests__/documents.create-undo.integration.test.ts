import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import * as salesEntities from '../../data/entities'
import { SalesCreditMemo, SalesCreditMemoLine, SalesInvoice, SalesInvoiceLine } from '../../data/entities'
import '../documents'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('sales document undo against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_undo', POSTGRES_USER: 'sales_undo', POSTGRES_PASSWORD: 'sales_undo' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_undo',
      user: 'sales_undo',
      password: 'sales_undo',
      entities: [
        ...Object.values(salesEntities).filter((entity) => typeof entity === 'function'),
        ActionLog,
        CustomFieldDef,
        CustomFieldValue,
      ],
    })
    await orm.schema.create()
    await orm.em.getConnection().execute(`
      create table sales_undo_delete_guard (
        invoice_id uuid constraint sales_undo_invoice_guard references sales_invoices(id) on delete restrict,
        credit_memo_id uuid constraint sales_undo_credit_memo_guard references sales_credit_memos(id) on delete restrict
      )
    `)
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const createScopedRbacService = (
    expectedUserId: string,
    expectedScope: { tenantId: string; organizationId: string },
    grantedFeatures: readonly string[],
  ) => {
    const allowed = new Set(grantedFeatures)
    const allows = async (
      userId: string,
      required: readonly string[],
      checkScope?: { tenantId?: string | null; organizationId?: string | null },
    ) => (
      userId === expectedUserId
      && checkScope?.tenantId === expectedScope.tenantId
      && checkScope?.organizationId === expectedScope.organizationId
      && required.every((feature) => allowed.has(feature))
    )
    return {
      userHasAllFeatures: allows,
      userHasAllFeaturesWithEntityManager: async (
        _em: unknown,
        userId: string,
        required: readonly string[],
        checkScope?: { tenantId?: string | null; organizationId?: string | null },
      ) => allows(userId, required, checkScope),
    }
  }

  async function seedCreditMemoUpdate() {
    const em = orm.em.fork()
    const scope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const actorUserId = randomUUID()
    const memo = em.create(SalesCreditMemo, {
      ...scope,
      creditMemoNumber: randomUUID(),
      currencyCode: 'EUR',
      reason: 'Original',
      grandTotalGrossAmount: '9007199254740993.000001',
      issueDate: new Date('2026-03-15T12:23:34.456Z'),
    }, { partial: true })
    await em.flush()
    const bus = new CommandBus()
    const commandId = 'sales.credit_memos.update'
    const context = () => {
      const requestEm = orm.em.fork()
      return {
        container: createContainer().register({
          em: asValue(requestEm),
          actionLogService: asValue(new ActionLogService(requestEm)),
          rbacService: asValue(createScopedRbacService(actorUserId, scope, ['sales.credit_memos.manage'])),
          dataEngine: asValue({ markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn() }),
        }),
        auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: [scope.organizationId],
      }
    }
    const update = async () => {
      await bus.execute(commandId, { input: { ...scope, id: memo.id, reason: 'Updated' }, ctx: context() })
      return orm.em.fork().findOneOrFail(ActionLog, { ...scope, commandId, resourceId: memo.id })
    }
    return {
      id: memo.id,
      commandId,
      update,
      undo: (token: string) => bus.undo(token, context()),
      read: () => orm.em.fork().findOneOrFail(SalesCreditMemo, { id: memo.id }),
    }
  }

  it('immediately undoes the persisted update using the timestamp and header round-tripped through the audit log', async () => {
    const { update, undo, read } = await seedCreditMemoUpdate()
    const log = await update()
    const updated = await read()
    expect(updated.reason).toBe('Updated')
    expect(log.snapshotAfter).toMatchObject({
      creditMemo: {
        updatedAt: updated.updatedAt.toISOString(),
        issueDate: '2026-03-15T12:23:34.456Z',
        grandTotalGrossAmount: '9007199254740993.000001',
      },
    })
    expect(log.undoToken).toEqual(expect.any(String))
    await undo(log.undoToken!)
    expect(await read()).toMatchObject({ reason: 'Original', grandTotalGrossAmount: '9007199254740993.000001' })
  })

  it('preserves an edit committed by another writer between execute and audit capture', async () => {
    const { id, commandId, update, undo, read } = await seedCreditMemoUpdate()
    const handler = commandRegistry.get(commandId)!
    const execute = handler.execute
    jest.spyOn(handler, 'execute').mockImplementationOnce(async (input, ctx) => {
      const result = await execute(input, ctx)
      const other = orm.em.fork()
      const memo = await other.findOneOrFail(SalesCreditMemo, { id })
      memo.reason = 'Later edit'
      await other.flush()
      return result
    })
    const log = await update()
    expect(log.undoToken).toEqual(expect.any(String))
    await expect(undo(log.undoToken!)).rejects.toMatchObject({ status: 409 })
    expect((await read()).reason).toBe('Later edit')
    expect(log.snapshotAfter).toMatchObject({ creditMemo: { reason: 'Updated' } })
  })

  it('restores the state committed by a preceding writer between prepare and execute', async () => {
    const { id, commandId, update, undo, read } = await seedCreditMemoUpdate()
    const handler = commandRegistry.get(commandId)!
    const execute = handler.execute
    jest.spyOn(handler, 'execute').mockImplementationOnce(async (input, ctx) => {
      const other = orm.em.fork()
      const memo = await other.findOneOrFail(SalesCreditMemo, { id })
      memo.currencyCode = 'USD'
      await other.flush()
      return execute(input, ctx)
    })
    const log = await update()
    expect(await read()).toMatchObject({ reason: 'Updated', currencyCode: 'USD' })
    expect(log.undoToken).toEqual(expect.any(String))
    await undo(log.undoToken!)
    expect(await read()).toMatchObject({ reason: 'Original', currencyCode: 'USD' })
    expect(log.snapshotBefore).toMatchObject({ creditMemo: { currencyCode: 'USD' } })
  })

  it('waits for a competing writer and compares its committed state under the undo row lock', async () => {
    const { id, update, undo, read } = await seedCreditMemoUpdate()
    const log = await update()
    const writer = orm.em.fork()
    await writer.begin()
    let waitingQuery: string | undefined
    let outcome: Promise<PromiseSettledResult<void>[]> | undefined
    try {
      const memo = await writer.findOneOrFail(SalesCreditMemo, { id })
      memo.reason = 'Concurrent update'
      await writer.flush()
      const [{ pid }] = await writer.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      outcome = Promise.allSettled([undo(log.undoToken!)])
      const deadline = Date.now() + 5000
      while (!waitingQuery && Date.now() < deadline) {
        const waiters = await orm.em.getConnection().execute<Array<{ query: string }>>(
          "select query from pg_stat_activity where wait_event_type = 'Lock' and ? = any(pg_blocking_pids(pid))",
          [pid],
        )
        waitingQuery = waiters[0]?.query
        if (!waitingQuery) await delay(20)
      }
      await writer.commit()
    } finally {
      if (writer.isInTransaction()) await writer.rollback()
    }
    const results = await outcome
    expect(waitingQuery).toMatch(/select .*sales_credit_memos.*for update/i)
    expect(results).toEqual([{ status: 'rejected', reason: expect.objectContaining({ status: 409 }) }])
    expect((await read()).reason).toBe('Concurrent update')
  })

  it.each(['invoice', 'credit memo'] as const)('preserves the %s and its lines after failure and retries with the same token', async (kind) => {
    const em = orm.em.fork()
    const scope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const actorUserId = randomUUID()
    const documentId = randomUUID()
    const lineId = randomUUID()
    const undoToken = randomUUID()
    const isInvoice = kind === 'invoice'
    const header = isInvoice ? SalesInvoice : SalesCreditMemo
    const line = isInvoice ? SalesInvoiceLine : SalesCreditMemoLine
    const documentFields = { ...scope, id: documentId, currencyCode: 'USD' }
    const lineFields = { ...scope, id: lineId, currencyCode: 'USD', name: 'Service' }
    if (isInvoice) {
      const invoice = em.create(SalesInvoice, { ...documentFields, invoiceNumber: documentId }, { partial: true })
      em.create(SalesInvoiceLine, { ...lineFields, invoice }, { partial: true })
    } else {
      const creditMemo = em.create(SalesCreditMemo, { ...documentFields, creditMemoNumber: documentId }, { partial: true })
      em.create(SalesCreditMemoLine, { ...lineFields, creditMemo }, { partial: true })
    }
    await em.flush()
    const runtimeContext = (contextEm: EntityManager): CommandRuntimeContext => ({
      container: createContainer().register({
        em: asValue(contextEm),
        actionLogService: asValue(new ActionLogService(contextEm)),
        rbacService: asValue(
          createScopedRbacService(actorUserId, scope, [isInvoice ? 'sales.invoices.manage' : 'sales.credit_memos.manage']),
        ),
        dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
      }),
      auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    })
    const after = isInvoice
      ? await commandRegistry
          .get('sales.invoices.create')
          ?.captureAfter?.({}, { invoiceId: documentId }, runtimeContext(orm.em.fork()))
      : { creditMemo: { id: documentId } }
    const log = em.create(ActionLog, {
      ...scope,
      actorUserId,
      commandId: isInvoice ? 'sales.invoices.create' : 'sales.credit_memos.create',
      undoToken,
      commandPayload: { undo: { after: JSON.parse(JSON.stringify(after)) } },
    }, { partial: true })
    await em.flush()

    const connection = em.getConnection()
    const guardColumn = isInvoice ? 'invoice_id' : 'credit_memo_id'
    await connection.execute(`insert into sales_undo_delete_guard (${guardColumn}) values (?)`, [documentId])
    const bus = new CommandBus()
    const undo = () => bus.undo(undoToken, runtimeContext(orm.em.fork()))
    const readDocument = (reader: EntityManager) => reader.findOne<SalesInvoice | SalesCreditMemo>(header, { id: documentId })
    const readLine = (reader: EntityManager) => reader.findOne<SalesInvoiceLine | SalesCreditMemoLine>(line, { id: lineId })

    try {
      await expect(undo()).rejects.toThrow(isInvoice ? 'sales_undo_invoice_guard' : 'sales_undo_credit_memo_guard')
      const afterFailure = orm.em.fork()
      expect(await readDocument(afterFailure)).toMatchObject({ id: documentId })
      expect(await readLine(afterFailure)).toMatchObject({ id: lineId, name: lineFields.name })
      expect(await afterFailure.findOne(ActionLog, { id: log.id })).toMatchObject({ executionState: 'done', undoToken })
    } finally {
      await connection.execute(`delete from sales_undo_delete_guard where ${guardColumn} = ?`, [documentId])
    }

    await expect(undo()).resolves.toBeUndefined()
    const afterRetry = orm.em.fork()
    expect(await readDocument(afterRetry)).toBeNull()
    expect(await readLine(afterRetry)).toBeNull()
    expect(await afterRetry.findOne(ActionLog, { id: log.id })).toMatchObject({ executionState: 'undone', undoToken: null })
  })

  it.each(['snapshot', 'legacy envelope'] as const)('restores a deleted credit memo and its lines from the %s', async (storage) => {
    const em = orm.em.fork()
    const scope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const actorUserId = randomUUID()
    const invoice = em.create(SalesInvoice, {
      ...scope, invoiceNumber: randomUUID(), currencyCode: 'USD',
    }, { partial: true })
    const memo = em.create(SalesCreditMemo, {
      ...scope,
      invoice,
      creditMemoNumber: randomUUID(),
      currencyCode: 'USD',
      reason: 'Corrected service charge',
      grandTotalGrossAmount: '12.30',
    }, { partial: true })
    const line = em.create(SalesCreditMemoLine, {
      ...scope, creditMemo: memo, currencyCode: 'USD', name: 'Service', totalGrossAmount: '12.30',
    }, { partial: true })
    await em.flush()

    const bus = new CommandBus()
    const markChange = jest.fn()
    const context = () => {
      const requestEm = orm.em.fork()
      return {
        container: createContainer().register({
          em: asValue(requestEm),
          actionLogService: asValue(new ActionLogService(requestEm)),
          rbacService: asValue(createScopedRbacService(actorUserId, scope, ['sales.credit_memos.manage'])),
          dataEngine: asValue({ markOrmEntityChange: markChange, flushOrmEntityChanges: jest.fn() }),
        }),
        auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: [scope.organizationId],
      }
    }
    const identifiers = { ...scope, id: memo.id }
    const { logEntry } = await bus.execute('sales.credit_memos.delete', { input: identifiers, ctx: context() })
    const reader = orm.em.fork()
    const entry = await reader.findOneOrFail(ActionLog, { id: logEntry!.id!, ...scope })
    const undoToken = entry.undoToken!
    expect(undoToken).toBeTruthy()
    if (storage === 'legacy envelope') {
      entry.commandPayload = { ...entry.commandPayload, undo: { before: entry.snapshotBefore } }
      entry.snapshotBefore = null
      await reader.flush()
    }

    expect(await reader.findOne(SalesCreditMemo, { ...identifiers, deletedAt: null })).toBeNull()
    expect(await reader.count(SalesCreditMemoLine, { ...scope, creditMemo: memo.id })).toBe(1)
    markChange.mockClear()
    await bus.undo(undoToken, context())

    const restoredReader = orm.em.fork()
    const restored = await restoredReader.findOneOrFail(SalesCreditMemo, { ...identifiers, deletedAt: null })
    expect(restored).toMatchObject({
      id: memo.id,
      createdAt: memo.createdAt,
      creditMemoNumber: memo.creditMemoNumber,
      currencyCode: memo.currencyCode,
      reason: memo.reason,
      grandTotalGrossAmount: expect.stringMatching(/^12\.30*$/),
    })
    expect(restored.invoice?.id).toBe(invoice.id)
    expect(await restoredReader.find(SalesCreditMemoLine, { ...scope, creditMemo: memo.id })).toEqual([
      expect.objectContaining({ id: line.id, name: line.name, totalGrossAmount: expect.stringMatching(/^12\.30*$/) }),
    ])
    expect(await restoredReader.findOne(ActionLog, { id: entry.id })).toMatchObject({
      executionState: 'undone', undoToken: null,
    })
    expect(markChange).toHaveBeenCalledTimes(1)
    expect(markChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'created', identifiers, indexer: { entityType: 'sales:sales_credit_memo' },
    }))
  })
})
