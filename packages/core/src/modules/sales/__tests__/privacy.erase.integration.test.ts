import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import * as salesEntities from '../data/entities'
import { SalesDocumentCreationKey, SalesOrder, SalesOrderLine, SalesQuote, SalesQuoteLine } from '../data/entities'
import { createSalesPrivacyHandler } from '../lib/privacy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('sales subject erasure against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'sales_erasure_test',
        POSTGRES_USER: 'sales_erasure_test',
        POSTGRES_PASSWORD: 'sales_erasure_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_erasure_test',
      user: 'sales_erasure_test',
      password: 'sales_erasure_test',
      entities: Object.values(salesEntities).filter((entity) => typeof entity === 'function'),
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

  it('physically deletes sole-subject orders, quotes and their lines in scope and can safely replay', async () => {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person', id: randomUUID() } as const
    const values = { ...scope, customerEntityId: subject.id, currencyCode: 'EUR' }
    const order = em.create(SalesOrder, { ...values, orderNumber: 'SOLE-ORDER' }, { partial: true })
    const quote = em.create(SalesQuote, { ...values, quoteNumber: 'SOLE-QUOTE' }, { partial: true })
    const orderLine = em.create(SalesOrderLine, { ...scope, order, currencyCode: 'EUR' }, { partial: true })
    const quoteLine = em.create(SalesQuoteLine, { ...scope, quote, currencyCode: 'EUR' }, { partial: true })
    const outsideScope = em.create(SalesOrder, {
      ...values, organizationId: randomUUID(), orderNumber: 'OUTSIDE-ORG',
    }, { partial: true })
    await em.flush()
    const keyedOrder = em.create(SalesDocumentCreationKey, {
      ...scope, creationKey: `checkout:${randomUUID()}:1`, documentKind: 'order', documentId: order.id, state: 'created',
    })
    const keyedQuote = em.create(SalesDocumentCreationKey, {
      ...scope, creationKey: `checkout:${randomUUID()}:1`, documentKind: 'quote', documentId: quote.id, state: 'created',
    })
    const keyedOutside = em.create(SalesDocumentCreationKey, {
      ...scope, organizationId: outsideScope.organizationId, creationKey: `checkout:${randomUUID()}:1`,
      documentKind: 'order', documentId: outsideScope.id, state: 'created',
    })
    await em.flush()

    const handler = createSalesPrivacyHandler({ em: orm.em.fork() })
    const request = { scope, subject, lookup: {} }
    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(preview).toMatchObject({ deleted: 4, anonymized: 0, blockers: [] })
    expect(await orm.em.fork().count(SalesOrder, { id: order.id })).toBe(1)
    expect(await orm.em.fork().count(SalesQuote, { id: quote.id })).toBe(1)

    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(result).toMatchObject({ deletedRefs: preview.deletedRefs, deleted: 4, blockers: [] })
    const reader = orm.em.fork()
    expect(await reader.count(SalesOrder, { id: order.id })).toBe(0)
    expect(await reader.count(SalesQuote, { id: quote.id })).toBe(0)
    expect(await reader.count(SalesOrderLine, { id: orderLine.id })).toBe(0)
    expect(await reader.count(SalesQuoteLine, { id: quoteLine.id })).toBe(0)
    expect(await reader.count(SalesOrder, { id: outsideScope.id })).toBe(1)
    const keyStates = Object.fromEntries((await reader.find(SalesDocumentCreationKey, {
      id: { $in: [keyedOrder.id, keyedQuote.id, keyedOutside.id] },
    })).map((entry) => [entry.id, { state: entry.state, documentId: entry.documentId }]))
    expect(keyStates).toEqual({
      [keyedOrder.id]: { state: 'removed', documentId: order.id },
      [keyedQuote.id]: { state: 'removed', documentId: quote.id },
      [keyedOutside.id]: { state: 'created', documentId: outsideScope.id },
    })
    await expect(handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' }))
      .resolves.toMatchObject({ deleted: 0, anonymized: 0, retained: [], blockers: [] })
  })

  it('refuses strict deletion of a shared quote and reports the surviving root during explicit fallback', async () => {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person', id: randomUUID() } as const
    const quote = em.create(SalesQuote, {
      ...scope,
      quoteNumber: 'SHARED-QUOTE',
      currencyCode: 'EUR',
      customerEntityId: subject.id,
      customerContactId: randomUUID(),
      comments: 'Shared record',
    }, { partial: true })
    await em.flush()

    const handler = createSalesPrivacyHandler({ em: orm.em.fork() })
    const request = { scope, subject, lookup: {} }
    const strict = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(strict).toMatchObject({
      deleted: 0,
      blockers: [{ table: 'sales_quotes', reason: 'other_party', requiresRootRef: subject }],
    })
    const fallback = await handler.eraseSubject!(request, {
      dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true,
    })
    expect(fallback).toMatchObject({
      deleted: 0,
      blockers: [],
      retained: [{ table: 'sales_quotes', reason: 'other_party', requiresRootRef: subject }],
    })
    const surviving = await orm.em.fork().findOneOrFail(SalesQuote, { id: quote.id })
    expect(surviving).toMatchObject({ comments: 'Shared record', customerEntityId: subject.id })
  })
})
