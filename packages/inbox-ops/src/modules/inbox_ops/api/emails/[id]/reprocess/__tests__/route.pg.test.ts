import recover, { metadata as recoveryMetadata } from '../../../../../workers/recover-extraction'
import extract from '../../../../../subscribers/extractionWorker'
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { asValue, createContainer } from 'awilix'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { InboxEmail, InboxSettings, InboxProposal, InboxProposalAction, InboxDiscrepancy } from '../../../../../data/entities'
import { executeAction } from '../../../../../lib/executionEngine'
import { POST as receive } from '../../../../webhook/inbound'
import { PATCH as complete } from '../../../../proposals/[id]/actions/[actionId]/complete/route'
import { POST as reprocess } from '../route'

const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const userId = randomUUID()
const mockContainer = createContainer()
const mockReadActions = jest.fn()
const mockEmit = jest.fn()

// Only the linked form's receipt and scope columns are read by the completion route.
function linkedEntitySchema(name: string, tableName: string) {
  return new EntitySchema<{ id: string; tenantId: string; organizationId: string; deletedAt?: Date | null }>({
    name, tableName,
    properties: {
      id: { type: 'uuid', primary: true },
      tenantId: { type: 'uuid' },
      organizationId: { type: 'uuid' },
      deletedAt: { type: 'datetime', nullable: true },
    },
  })
}
const salesOrder = linkedEntitySchema('SalesOrder', 'sales_orders')
const catalogProduct = linkedEntitySchema('CatalogProduct', 'catalog_products')

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: async () => scope.organizationId,
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: userId, tenantId: scope.tenantId, orgId: scope.organizationId }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))
jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/events', () => ({
  emitInboxOpsEvent: (...args: unknown[]) => mockEmit(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/encryption/find')
  return {
    ...actual,
    findWithDecryption: async (...args: unknown[]) => {
      const rows = await actual.findWithDecryption(...args)
      if (args[1] === InboxProposalAction) await mockReadActions()
      return rows
    },
  }
})

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Inbox delivery and retirement concurrency', () => {
  let postgres: StartedTestContainer
  let orm: MikroORM<PostgreSqlDriver>
  const secret = randomUUID()
  const originalSecret = process.env.INBOX_OPS_WEBHOOK_SECRET

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_HOST_AUTH_METHOD: 'trust' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [InboxEmail, InboxSettings, InboxProposal, InboxProposalAction, InboxDiscrepancy, salesOrder, catalogProduct],
      host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'postgres', user: 'postgres',
    })
    await orm.schema.create()
    mockContainer.register({
      em: asValue(orm.em.fork()), eventBus: asValue(null),
      rbacService: asValue({ userHasAllFeatures: async () => true }),
      SalesOrder: asValue(salesOrder), CatalogProduct: asValue(catalogProduct),
    })
    process.env.INBOX_OPS_WEBHOOK_SECRET = secret
  }, 120_000)

  afterAll(async () => {
    if (originalSecret === undefined) delete process.env.INBOX_OPS_WEBHOOK_SECRET
    else process.env.INBOX_OPS_WEBHOOK_SECRET = originalSecret
    await orm?.close(true)
    await postgres?.stop()
  })

  it('accepts concurrent repeats once and suppresses replay after deletion', async () => {
    const em = orm.em.fork()
    const to = 'ops@example.test'
    em.create(InboxSettings, { ...scope, inboxAddress: to })
    await em.flush()
    const body = JSON.stringify({ to, from: 'sender@example.test', text: '10 crates', messageId: '<one@test>' })
    const timestamp = String(Math.floor(Date.now() / 1000))
    const deliver = () => receive(new Request('http://localhost/api/inbox_ops/webhook/inbound', {
      method: 'POST', body,
      headers: {
        'x-webhook-timestamp': timestamp,
        'x-webhook-signature': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex'),
      },
    }))
    const results = await Promise.all([deliver(), deliver()])
    expect(results.map((result) => result.status)).toEqual([200, 200])
    const match = { ...scope, messageId: '<one@test>' }
    expect(await em.count(InboxEmail, match)).toBe(1)
    await em.nativeUpdate(InboxEmail, match, { deletedAt: new Date() })
    expect((await deliver()).status).toBe(200)
    expect(await em.count(InboxEmail, match)).toBe(1)
    expect(mockEmit.mock.calls.filter(([event]) => event === 'inbox_ops.email.received')).toHaveLength(1)
  })

  it('recovers abandoned claims and prevents a deleted email from being claimed', async () => {
    const em = orm.em.fork()
    const previous = new Date(Date.now() - 60 * 60_000)
    const abandoned = em.create(InboxEmail, {
      ...scope, id: randomUUID(), subject: 'Abandoned', receivedAt: previous, updatedAt: previous,
      status: 'processing', metadata: { extractionOwner: 'expired', source: 'text_extract' },
      forwardedByAddress: 'sender@example.test', toAddress: 'ops@example.test',
    })
    const deleted = em.create(InboxEmail, {
      ...scope, id: randomUUID(), subject: 'Removed', receivedAt: previous, deletedAt: previous,
      status: 'received', forwardedByAddress: 'sender@example.test', toAddress: 'ops@example.test',
    })
    await em.flush()
    const ctx = {
      jobId: 'recovery-job', queueName: recoveryMetadata.queue, attemptNumber: 1,
      resolve: mockContainer.resolve.bind(mockContainer),
    }
    await recover({ id: ctx.jobId, createdAt: new Date().toISOString(), payload: {} }, ctx)
    const pending = await em.fork().findOneOrFail(InboxEmail, { ...scope, id: abandoned.id })
    expect(pending.status).toBe('received')
    expect(pending.metadata).toEqual({ source: 'text_extract', extractionRetries: 1 })
    const pickup = (email: InboxEmail) => extract({
      ...scope, emailId: email.id, forwardedByAddress: email.forwardedByAddress, subject: email.subject,
    }, ctx)
    await pickup(deleted)
    expect(await em.fork().count(InboxEmail, { ...scope, id: deleted.id, status: 'received' })).toBe(1)
    // Empty body terminates locally after the real worker claim, without an LLM.
    await pickup(pending)
    const failed = await em.fork().findOneOrFail(InboxEmail, { ...scope, id: abandoned.id })
    expect(failed.status).toBe('failed')
    expect(failed.processingError).toBe('No text content found in email')
    expect(failed.metadata).toEqual({ source: 'text_extract', extractionRetries: 1 })
  })

  it.each(['order', 'product'])('reserves one %s form across creation, reprocessing and receipt replay', async (kind) => {
    const em = orm.em.fork()
    const email = em.create(InboxEmail, {
      ...scope, id: randomUUID(), subject: 'Review', receivedAt: new Date(), status: 'needs_review',
      rawText: '10 crates', forwardedByAddress: 'sender@example.test', toAddress: 'ops@example.test',
    })
    const proposal = em.create(InboxProposal, {
      ...scope, id: randomUUID(), inboxEmailId: email.id, summary: 'Review', participants: [], confidence: '0.95',
    })
    const action = em.create(InboxProposalAction, {
      ...scope, id: randomUUID(), proposalId: proposal.id, actionType: kind === 'order' ? 'create_order' : 'create_product',
      sortOrder: 0, description: 'Review', confidence: '0.95', payload: { title: 'Crate' },
    })
    await em.flush()
    const url = `http://localhost/api/inbox_ops/proposals/${proposal.id}/actions/${action.id}/complete`
    const patch = (body: Record<string, unknown>) => complete(new Request(url, {
      method: 'PATCH', body: JSON.stringify({ expectedUpdatedAt: action.updatedAt.toISOString(), ...body }),
    }))
    const owners = [randomUUID(), randomUUID()]
    const attempts = await Promise.all(owners.map((reservationId) => patch({ operation: 'reserve', reservationId })))
    expect(attempts.map(({ status }) => status).sort()).toEqual([200, 409])
    const reservationId = owners[attempts.findIndex(({ status }) => status === 200)]
    // Pause the winning form between claiming the action and submitting its receipt.
    const retired = await reprocess(new Request(`http://localhost/api/inbox_ops/emails/${email.id}/reprocess`, { method: 'POST' }))
    expect(retired.status).toBe(409)
    const receipt = { reservationId, createdEntityId: randomUUID(), createdEntityType: kind === 'order' ? 'sales_order' : 'catalog_product' }
    const target = kind === 'order' ? salesOrder : catalogProduct
    const alternateId = randomUUID()
    const outsideOrgId = randomUUID()
    const deletedId = randomUUID()
    await em.insertMany(target, [
      { ...scope, id: receipt.createdEntityId },
      { ...scope, id: alternateId },
      { ...scope, id: outsideOrgId, organizationId: randomUUID() },
      { ...scope, id: deletedId, deletedAt: new Date() },
    ])
    for (const createdEntityId of [randomUUID(), outsideOrgId, deletedId]) {
      expect((await patch({ ...receipt, createdEntityId })).status).toBe(404)
    }
    expect(await em.fork().findOneOrFail(InboxProposalAction, action.id)).toMatchObject({
      status: 'processing', createdEntityId: null, metadata: { externalReservation: { id: reservationId } },
    })
    expect((await patch(receipt)).status).toBe(200)
    expect((await patch(receipt)).status).toBe(200)
    expect((await patch({ ...receipt, createdEntityId: alternateId })).status).toBe(409)
    expect(await em.fork().findOneOrFail(InboxProposalAction, action.id)).toMatchObject({
      status: 'executed', createdEntityId: receipt.createdEntityId, executionError: null,
    })
  })

  it('makes a concurrent acceptance wait for retirement, then rejects the stale claim', async () => {
    const em = orm.em.fork()
    const email = em.create(InboxEmail, {
      ...scope, id: randomUUID(), subject: 'Order', receivedAt: new Date(), status: 'needs_review',
      rawText: '10 crates', forwardedByAddress: 'sender@example.test', toAddress: 'ops@example.test',
    })
    const proposal = em.create(InboxProposal, {
      ...scope, id: randomUUID(), inboxEmailId: email.id, summary: 'Order', participants: [], confidence: '0.40',
    })
    const action = em.create(InboxProposalAction, {
      ...scope, id: randomUUID(), proposalId: proposal.id, actionType: 'draft_reply', sortOrder: 0,
      description: 'Reply', confidence: '0.40', payload: { to: 'sender@example.test', subject: 'Order', body: 'OK' },
    })
    await em.flush()
    let resume!: () => void
    const pause = new Promise<void>((resolve) => { resume = resolve })
    const read = new Promise<void>((resolve) => {
      mockReadActions.mockImplementationOnce(() => { resolve(); return pause })
    })
    const retiring = reprocess(new Request(`http://localhost/api/inbox_ops/emails/${email.id}/reprocess`, { method: 'POST' }))
    await Promise.race([read, retiring.then((result) => {
      throw new Error(`Retirement exited before the action read (${result.status})`)
    })])
    const executing = executeAction(action, { ...scope, userId, em: em.fork(), container: mockContainer })
    let blocked = false
    try {
      for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
        const rows = await em.execute(
          `select pid from pg_stat_activity where query like '%inbox_proposals%'
             and cardinality(pg_blocking_pids(pid)) > 0`,
        )
        blocked = rows.length > 0
        if (!blocked) await delay(20)
      }
    } finally {
      resume()
    }
    const [retired, accepted] = await Promise.all([retiring, executing])
    expect(blocked).toBe(true)
    expect(retired.status).toBe(200)
    expect(accepted.statusCode).toBe(409)
    expect(await em.fork().count(InboxProposalAction, { id: action.id, status: 'rejected' })).toBe(1)
  })
})
