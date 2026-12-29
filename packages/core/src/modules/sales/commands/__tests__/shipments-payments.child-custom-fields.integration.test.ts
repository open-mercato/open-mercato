/** @jest-environment node */

// Persisted, real-Postgres coverage for the #10904 review finding: the
// shipment-item/payment-allocation custom-field unit tests mock the EAV
// reader/writer, so a persisted multi-child round trip (and the parent
// optimistic-lock guard that must run before any child write) was never
// exercised. This file runs the REAL registered commands against a real
// database — nothing here mocks `setRecordCustomFields(Batch)`.

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { E } from '#generated/entities.ids.generated'
import * as salesEntities from '../../data/entities'
import { loadShipmentSnapshot } from '../shipments'
import { loadPaymentSnapshot } from '../payments'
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
  resolveNotificationService: () => {
    throw new Error('notifications are not wired in this integration test')
  },
}))

jest.mock('../../notifications', () => ({ notificationTypes: [] }))

// Route-level fixtures (shipment/payment POST+PUT) need the request-scope
// helpers the CRUD factory calls before it ever reaches the command: auth,
// organization-scope resolution and the request DI container. Each test
// points `currentRouteAuth`/`currentRouteResolve` at its own fixture so the
// mocked modules stay generic across cases.
let currentRouteAuth: { sub: string; tenantId: string; orgId: string } | null = null
let currentRouteResolve: ((token: string) => unknown) | null = null
let currentRouteRegistrations: ReadonlySet<string> = new Set()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => currentRouteAuth,
  getAuthFromCookies: async () => currentRouteAuth,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    selectedId: currentRouteAuth?.orgId ?? null,
    filterIds: currentRouteAuth ? [currentRouteAuth.orgId] : [],
    allowedIds: currentRouteAuth ? [currentRouteAuth.orgId] : [],
    tenantId: currentRouteAuth?.tenantId ?? null,
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    hasRegistration: (token: string) => {
      if (!currentRouteResolve) throw new Error(`[internal] unexpected resolve(${token}) — no route fixture installed`)
      return currentRouteRegistrations.has(token)
    },
    resolve: (token: string) => {
      if (!currentRouteResolve) throw new Error(`[internal] unexpected resolve(${token}) — no route fixture installed`)
      return currentRouteResolve(token)
    },
  }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

// Every exported entity class from the module, so every relation target
// (SalesChannel, SalesShippingMethod, SalesPaymentMethod, SalesInvoice, ...)
// is registered without hand-enumerating the full ManyToOne/OneToMany graph.
const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)

function buildCtx(em: EntityManager, scope: { tenantId: string; organizationId: string }, request?: Request): CommandRuntimeContext {
  const dataEngine = { markOrmEntityChange: jest.fn() }
  const dependencies: Record<string, unknown> = { em, dataEngine }
  return {
    container: {
      resolve: (token: string) => dependencies[token],
    } as unknown as AwilixContainer,
    auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    request: request ?? undefined,
  }
}

// Wires the real registered command (via the real CommandBus, so route-level
// dispatch, mutation guards and the indexer declaration all run exactly as
// they would in production) behind the actual exported POST/PUT handlers —
// the #10904 review's missing "HTTP-boundary" coverage. The DI container only
// provides the real `em`/`dataEngine`/`commandBus`; every other token throws
// (matching the known-good `encrypted-custom-fields.pg.test.ts` pattern) so a
// handler reaching for something unexpected fails loudly instead of silently
// no-oping.
function installRouteFixture(em: EntityManager, scope: { tenantId: string; organizationId: string }) {
  const bus = { emitEvent: jest.fn(async () => undefined) }
  const commandBus = new CommandBus()
  const dataEngine = new DefaultDataEngine(em, { resolve: (token: string) => resolve(token), hasRegistration: (token: string) => Object.hasOwn(services, token) } as unknown as AwilixContainer)
  const services: Record<string, unknown> = {
    em: em,
    dataEngine: dataEngine,
    eventBus: bus,
    commandBus: commandBus,
    tenantEncryptionService: null,
    crudMutationGuardService: null,
    rbacService: { userHasAllFeatures: async () => true, getGrantedFeatures: async () => undefined },
    accessScopeQueryHook: null,
    accessScopeFieldHook: null,
  }
  const resolve = (token: string): unknown => {
    if (!Object.hasOwn(services, token)) throw new Error(`[internal] unexpected resolve(${token})`)
    return services[token]
  }
  currentRouteAuth = { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId }
  currentRouteResolve = resolve
  currentRouteRegistrations = new Set(Object.keys(services))
  return { bus, commandBus, dataEngine }
}

function jsonRequest(url: string, method: 'POST' | 'PUT', body: unknown): Request {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function handler(commandId: string) {
  const command = commandRegistry.get(commandId)
  if (!command) throw new Error(`[internal] ${commandId} is not registered`)
  return command
}

// Matches the shape `extractUndoPayload`/`resolveRedoSnapshot` read off a persisted
// action-log row (`commandPayload`), serialized the same way `ActionLogService.log`
// would round-trip it through JSON.
function serializeLog(payload: unknown): { commandPayload: unknown } {
  return { commandPayload: JSON.parse(JSON.stringify(payload)) }
}

afterEach(() => {
  currentRouteAuth = null
  currentRouteResolve = null
  currentRouteRegistrations = new Set()
})

describeWithPostgres('shipment item / payment allocation custom fields — persisted multi-child round trip (#10904)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_child_cf_test', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_child_cf_test',
      user: 'postgres',
      password,
      entities: [...SALES_ENTITY_CLASSES, CustomFieldDef, CustomFieldValue],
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

  async function createOrderWithLines(
    em: EntityManager,
    scope: { tenantId: string; organizationId: string },
    lineCount: number,
  ): Promise<{ orderId: string; lineIds: string[] }> {
    const order = em.create(salesEntities.SalesOrder, {
      ...scope,
      orderNumber: `QA-${randomUUID()}`,
      currencyCode: 'USD',
      // Non-zero so the "fully paid"/"fully refunded" guards (coversGrandTotal
      // against a 0 total trivially returns true) never misfire while this
      // fixture never books an actual payment/refund.
      grandTotalGrossAmount: '1000',
      grandTotalNetAmount: '1000',
    })
    const lines = Array.from({ length: lineCount }, () =>
      em.create(salesEntities.SalesOrderLine, {
        ...scope,
        order,
        currencyCode: 'USD',
        quantity: '10',
      }),
    )
    await em.flush()
    return { orderId: order.id, lineIds: lines.map((line) => line.id) }
  }

  it('captures the same order children as individual reads with one field query per entity type', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 2)
    for (const entityId of [E.sales.sales_shipment_item, E.sales.sales_payment_allocation]) {
      em.create(CustomFieldDef, { ...scope, entityId, key: 'marker', kind: 'text', isActive: true }, { partial: true })
    }
    await em.flush()
    for (const [index, orderLineId] of lineIds.entries()) {
      const customFields = { marker: String(index) }
      const shipment = await handler('sales.shipments.create').execute({
        ...scope, orderId, items: [{ orderLineId, quantity: 1, customFields }],
      }, buildCtx(orm.em.fork(), scope)) as { shipmentId: string }
      if (index === 0) {
        await em.nativeUpdate(salesEntities.SalesShipment, { ...scope, id: shipment.shipmentId }, { itemsSnapshot: null })
      }
      await handler('sales.payments.create').execute({
        ...scope, orderId, amount: 10, currencyCode: 'USD',
        allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields }],
      }, buildCtx(orm.em.fork(), scope))
    }

    const readEm = orm.em.fork()
    const reads = jest.spyOn(readEm, 'find')
    const singleReads = jest.spyOn(readEm, 'findOne')
    const prepared = await handler('sales.orders.update').prepare?.({ ...scope, id: orderId, tags: [] }, buildCtx(readEm, scope))
    const snapshot = prepared?.before as { shipments: { id: string }[]; payments: { id: string }[] }
    expect(snapshot.shipments).toHaveLength(2)
    expect(snapshot.payments).toHaveLength(2)
    for (const entity of [salesEntities.SalesShipment, salesEntities.SalesPayment]) {
      expect(singleReads.mock.calls.filter(([model]) => model === entity)).toHaveLength(0)
    }
    const fieldReads = reads.mock.calls.filter(([model]) => model === CustomFieldValue)
    for (const entityId of [E.sales.sales_shipment, E.sales.sales_shipment_item, E.sales.sales_payment, E.sales.sales_payment_allocation]) {
      const calls = fieldReads.filter(([, filter]) => typeof filter === 'object' && filter && 'entityId' in filter && filter.entityId === entityId)
      expect(calls).toHaveLength(1)
      expect(calls[0][1]).toMatchObject({ recordId: { $in: [expect.any(String), expect.any(String)] } })
    }
    const shipments = await Promise.all(snapshot.shipments.map(({ id }) => loadShipmentSnapshot(orm.em.fork(), id)))
    const payments = await Promise.all(snapshot.payments.map(({ id }) => loadPaymentSnapshot(orm.em.fork(), id, scope)))
    expect(JSON.stringify(snapshot.shipments)).toBe(JSON.stringify(shipments))
    expect(JSON.stringify(snapshot.payments)).toBe(JSON.stringify(payments))
  }, 30_000)

  it('shipment create persists distinguishable custom fields for two items, readable after commit from a fresh connection', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_shipment_item, key: 'inspector', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 2)

    const create = commandRegistry.get('sales.shipments.create')
    if (!create) throw new Error('[internal] sales.shipments.create is not registered')
    const ctx = buildCtx(em, scope)

    const result = await create.execute({
      orderId,
      ...scope,
      items: [
        { orderLineId: lineIds[0], quantity: 2, customFields: { inspector: 'Alice' } },
        { orderLineId: lineIds[1], quantity: 3, customFields: { inspector: 'Bob' } },
      ],
    }, ctx) as { shipmentId: string }

    const readEm = orm.em.fork()
    const items = await readEm.find(salesEntities.SalesShipmentItem, { shipment: result.shipmentId })
    expect(items).toHaveLength(2)
    const itemIds = items.map((item) => item.id)
    const values = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_shipment_item, recordIds: itemIds, tenantFallbacks: [scope.tenantId] })

    const byOrderLine = new Map(items.map((item) => [
      typeof item.orderLine === 'string' ? item.orderLine : item.orderLine.id,
      item.id,
    ]))
    expect(values[byOrderLine.get(lineIds[0])!]?.cf_inspector).toBe('Alice')
    expect(values[byOrderLine.get(lineIds[1])!]?.cf_inspector).toBe('Bob')
  }, 30_000)

  it('shipment update purges the replaced item\'s custom field rows and persists the new item\'s values', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_shipment_item, key: 'inspector', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 2)

    const create = commandRegistry.get('sales.shipments.create')
    const update = commandRegistry.get('sales.shipments.update')
    if (!create || !update) throw new Error('[internal] shipment create/update commands are not registered')

    const created = await create.execute({
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[0], quantity: 2, customFields: { inspector: 'Alice' } }],
    }, buildCtx(em, scope)) as { shipmentId: string }

    const before = await orm.em.fork().find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    expect(before).toHaveLength(1)
    const staleItemId = before[0].id

    await update.execute({
      id: created.shipmentId,
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[1], quantity: 1, customFields: { inspector: 'Carol' } }],
    }, buildCtx(orm.em.fork(), scope))

    const readEm = orm.em.fork()
    const after = await readEm.find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    expect(after).toHaveLength(1)
    const newItemId = after[0].id
    expect(newItemId).not.toBe(staleItemId)

    const staleValues = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_shipment_item, recordIds: [staleItemId], tenantFallbacks: [scope.tenantId] })
    expect(staleValues[staleItemId]?.cf_inspector).toBeUndefined()
    const newValues = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_shipment_item, recordIds: [newItemId], tenantFallbacks: [scope.tenantId] })
    expect(newValues[newItemId]?.cf_inspector).toBe('Carol')
  }, 30_000)

  it('payment create persists distinguishable custom fields for two allocations, readable after commit', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_payment_allocation, key: 'memo', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const create = commandRegistry.get('sales.payments.create')
    if (!create) throw new Error('[internal] sales.payments.create is not registered')

    const result = await create.execute({
      orderId,
      ...scope,
      amount: 70,
      currencyCode: 'USD',
      allocations: [
        { orderId, amount: 30, currencyCode: 'USD', customFields: { memo: 'first tranche' } },
        { orderId, amount: 40, currencyCode: 'USD', customFields: { memo: 'second tranche' } },
      ],
    }, buildCtx(em, scope)) as { paymentId: string }

    const readEm = orm.em.fork()
    const allocations = await readEm.find(salesEntities.SalesPaymentAllocation, { payment: result.paymentId })
    expect(allocations).toHaveLength(2)
    const allocationIds = allocations.map((allocation) => allocation.id)
    const values = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_payment_allocation, recordIds: allocationIds, tenantFallbacks: [scope.tenantId] })

    const byAmount = new Map(allocations.map((allocation) => [String(allocation.amount), allocation.id]))
    expect(values[byAmount.get('30.0000')!]?.cf_memo ?? values[byAmount.get('30')!]?.cf_memo).toBe('first tranche')
    expect(values[byAmount.get('40.0000')!]?.cf_memo ?? values[byAmount.get('40')!]?.cf_memo).toBe('second tranche')
  }, 30_000)

  it('payment update purges the replaced allocation\'s custom field rows and persists the new allocation\'s values', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_payment_allocation, key: 'memo', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const create = commandRegistry.get('sales.payments.create')
    const update = commandRegistry.get('sales.payments.update')
    if (!create || !update) throw new Error('[internal] payment create/update commands are not registered')

    const created = await create.execute({
      orderId,
      ...scope,
      amount: 10,
      currencyCode: 'USD',
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'original' } }],
    }, buildCtx(em, scope)) as { paymentId: string }

    const before = await orm.em.fork().find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    expect(before).toHaveLength(1)
    const staleAllocationId = before[0].id

    await update.execute({
      id: created.paymentId,
      ...scope,
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'replaced' } }],
    }, buildCtx(orm.em.fork(), scope))

    const readEm = orm.em.fork()
    const after = await readEm.find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    expect(after).toHaveLength(1)
    const newAllocationId = after[0].id
    expect(newAllocationId).not.toBe(staleAllocationId)

    const staleValues = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_payment_allocation, recordIds: [staleAllocationId], tenantFallbacks: [scope.tenantId] })
    expect(staleValues[staleAllocationId]?.cf_memo).toBeUndefined()
    const newValues = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_payment_allocation, recordIds: [newAllocationId], tenantFallbacks: [scope.tenantId] })
    expect(newValues[newAllocationId]?.cf_memo).toBe('replaced')
  }, 30_000)

  it('refuses a stale order version before writing any shipment item, and succeeds against the fresh version', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 1)

    const staleOrder = await orm.em.fork().findOneOrFail(salesEntities.SalesOrder, { id: orderId })
    const staleUpdatedAt = staleOrder.updatedAt.toISOString()

    // Advance the order's own updated_at independently of the shipment write,
    // the same way any other sub-resource mutation (a line edit, a payment)
    // would — so the header captured above is now stale.
    const bumpEm = orm.em.fork()
    const orderToBump = await bumpEm.findOneOrFail(salesEntities.SalesOrder, { id: orderId })
    orderToBump.internalNotes = 'bumped for staleness'
    await bumpEm.flush()
    const freshOrder = await orm.em.fork().findOneOrFail(salesEntities.SalesOrder, { id: orderId })
    const freshUpdatedAt = freshOrder.updatedAt.toISOString()
    expect(freshUpdatedAt).not.toBe(staleUpdatedAt)

    const create = commandRegistry.get('sales.shipments.create')
    if (!create) throw new Error('[internal] sales.shipments.create is not registered')

    const staleRequest = new Request('http://localhost/api/sales/shipments', {
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: staleUpdatedAt },
    })
    await expect(create.execute({
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[0], quantity: 1, customFields: { inspector: 'should-not-persist' } }],
    }, buildCtx(orm.em.fork(), scope, staleRequest))).rejects.toMatchObject({ status: 409 })

    const itemsForOrder = await orm.em.fork().find(salesEntities.SalesShipment, { order: orderId })
    expect(itemsForOrder).toHaveLength(0)

    const freshRequest = new Request('http://localhost/api/sales/shipments', {
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: freshUpdatedAt },
    })
    const created = await create.execute({
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[0], quantity: 1, customFields: { inspector: 'persists-now' } }],
    }, buildCtx(orm.em.fork(), scope, freshRequest)) as { shipmentId: string }

    const shipments = await orm.em.fork().find(salesEntities.SalesShipment, { order: orderId })
    expect(shipments).toHaveLength(1)
    expect(shipments[0].id).toBe(created.shipmentId)
  }, 30_000)

  it('keeps shipment-item custom field values scoped per organization for the same definition key', async () => {
    const tenantId = randomUUID()
    const orgA = { tenantId, organizationId: randomUUID() }
    const orgB = { tenantId, organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...orgA, entityId: E.sales.sales_shipment_item, key: 'warehouse', kind: 'text', isActive: true,
    })
    em.create(CustomFieldDef, {
      ...orgB, entityId: E.sales.sales_shipment_item, key: 'warehouse', kind: 'text', isActive: true,
    })
    await em.flush()

    const { orderId: orderA, lineIds: linesA } = await createOrderWithLines(em, orgA, 1)
    const { orderId: orderB, lineIds: linesB } = await createOrderWithLines(em, orgB, 1)

    const create = commandRegistry.get('sales.shipments.create')
    if (!create) throw new Error('[internal] sales.shipments.create is not registered')

    const resultA = await create.execute({
      orderId: orderA,
      ...orgA,
      items: [{ orderLineId: linesA[0], quantity: 1, customFields: { warehouse: 'WH-A' } }],
    }, buildCtx(orm.em.fork(), orgA)) as { shipmentId: string }
    const resultB = await create.execute({
      orderId: orderB,
      ...orgB,
      items: [{ orderLineId: linesB[0], quantity: 1, customFields: { warehouse: 'WH-B' } }],
    }, buildCtx(orm.em.fork(), orgB)) as { shipmentId: string }

    const readEm = orm.em.fork()
    const itemsA = await readEm.find(salesEntities.SalesShipmentItem, { shipment: resultA.shipmentId })
    const itemsB = await readEm.find(salesEntities.SalesShipmentItem, { shipment: resultB.shipmentId })

    const valuesA = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_shipment_item, recordIds: [itemsA[0].id], tenantFallbacks: [tenantId] })
    const valuesB = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_shipment_item, recordIds: [itemsB[0].id], tenantFallbacks: [tenantId] })
    expect(valuesA[itemsA[0].id]?.cf_warehouse).toBe('WH-A')
    expect(valuesB[itemsB[0].id]?.cf_warehouse).toBe('WH-B')

    const rawRowA = await readEm.findOneOrFail(CustomFieldValue, { recordId: itemsA[0].id, fieldKey: 'warehouse' })
    const rawRowB = await readEm.findOneOrFail(CustomFieldValue, { recordId: itemsB[0].id, fieldKey: 'warehouse' })
    expect(rawRowA.organizationId).toBe(orgA.organizationId)
    expect(rawRowB.organizationId).toBe(orgB.organizationId)
  }, 30_000)

  it('refuses a stale order version before writing any payment allocation, and succeeds against the fresh version', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const staleOrder = await orm.em.fork().findOneOrFail(salesEntities.SalesOrder, { id: orderId })
    const staleUpdatedAt = staleOrder.updatedAt.toISOString()

    const bumpEm = orm.em.fork()
    const orderToBump = await bumpEm.findOneOrFail(salesEntities.SalesOrder, { id: orderId })
    orderToBump.internalNotes = 'bumped for staleness'
    await bumpEm.flush()
    const freshUpdatedAt = (await orm.em.fork().findOneOrFail(salesEntities.SalesOrder, { id: orderId })).updatedAt.toISOString()
    expect(freshUpdatedAt).not.toBe(staleUpdatedAt)

    const create = handler('sales.payments.create')

    const staleRequest = new Request('http://localhost/api/sales/payments', {
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: staleUpdatedAt },
    })
    await expect(create.execute({
      orderId,
      ...scope,
      amount: 10,
      currencyCode: 'USD',
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'should-not-persist' } }],
    }, buildCtx(orm.em.fork(), scope, staleRequest))).rejects.toMatchObject({ status: 409 })

    const paymentsForOrder = await orm.em.fork().find(salesEntities.SalesPayment, { order: orderId })
    expect(paymentsForOrder).toHaveLength(0)
    const allocationsForOrder = await orm.em.fork().find(salesEntities.SalesPaymentAllocation, { order: orderId })
    expect(allocationsForOrder).toHaveLength(0)

    const freshRequest = new Request('http://localhost/api/sales/payments', {
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: freshUpdatedAt },
    })
    const created = await create.execute({
      orderId,
      ...scope,
      amount: 10,
      currencyCode: 'USD',
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'persists-now' } }],
    }, buildCtx(orm.em.fork(), scope, freshRequest)) as { paymentId: string }

    const payments = await orm.em.fork().find(salesEntities.SalesPayment, { order: orderId })
    expect(payments).toHaveLength(1)
    expect(payments[0].id).toBe(created.paymentId)
  }, 30_000)

  it('denies a shipment create against another tenant/organization\'s order, writing no shipment row and no custom field row', async () => {
    const ownerScope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const attackerScope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...attackerScope, entityId: E.sales.sales_shipment_item, key: 'inspector', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId, lineIds } = await createOrderWithLines(em, ownerScope, 1)

    const create = handler('sales.shipments.create')

    // The order exists, but under a different tenant/organization than the
    // caller's own scope — the command must look it up WITHIN that scope
    // (not just by id) and reject before any shipment/EAV row is written.
    await expect(create.execute({
      orderId,
      ...attackerScope,
      items: [{ orderLineId: lineIds[0], quantity: 1, customFields: { inspector: 'should-not-persist' } }],
      // ensureTenantScope/ensureOrganizationScope reject the mismatched scope before the
      // command ever looks the order up, so the caller sees 403 — never a 404 that would
      // hint whether a record exists outside their scope.
    }, buildCtx(orm.em.fork(), attackerScope))).rejects.toMatchObject({ status: 403 })

    const readEm = orm.em.fork()
    expect(await readEm.find(salesEntities.SalesShipment, { order: orderId })).toHaveLength(0)
    expect(await readEm.find(CustomFieldValue, { entityId: E.sales.sales_shipment_item, tenantId: attackerScope.tenantId })).toHaveLength(0)
  }, 30_000)

  it('undoes a shipment create by deleting the shipment and purging its items\' custom field rows, then redo restores both items with their values', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_shipment_item, key: 'inspector', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 2)

    const create = handler('sales.shipments.create')
    const input = {
      orderId,
      ...scope,
      items: [
        { orderLineId: lineIds[0], quantity: 2, customFields: { inspector: 'Alice' } },
        { orderLineId: lineIds[1], quantity: 3, customFields: { inspector: 'Bob' } },
      ],
    }
    const ctx = buildCtx(em, scope)
    const result = await create.execute(input, ctx) as { shipmentId: string }
    const after = await create.captureAfter!(input, result, ctx)
    const log = await create.buildLog!({ snapshots: { after }, result, ctx })
    const logEntry = serializeLog(log?.payload)

    const itemsBeforeUndo = await orm.em.fork().find(salesEntities.SalesShipmentItem, { shipment: result.shipmentId })
    expect(itemsBeforeUndo).toHaveLength(2)
    const itemIds = itemsBeforeUndo.map((item) => item.id).sort()

    await create.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    expect(await afterUndoEm.find(salesEntities.SalesShipment, { id: result.shipmentId })).toHaveLength(0)
    expect(await afterUndoEm.find(salesEntities.SalesShipmentItem, { shipment: result.shipmentId })).toHaveLength(0)
    expect(await afterUndoEm.find(CustomFieldValue, { recordId: { $in: itemIds } })).toHaveLength(0)

    if (!create.redo) throw new Error('[internal] sales.shipments.create has no redo')
    await create.redo({ ctx: buildCtx(orm.em.fork(), scope), logEntry })

    const afterRedoEm = orm.em.fork()
    const restoredItems = await afterRedoEm.find(salesEntities.SalesShipmentItem, { shipment: result.shipmentId })
    expect(restoredItems.map((item) => item.id).sort()).toEqual(itemIds)
    const restoredValues = await loadCustomFieldValues({
      em: afterRedoEm, entityId: E.sales.sales_shipment_item, recordIds: itemIds, tenantFallbacks: [scope.tenantId],
    })
    expect(Object.values(restoredValues).map((value) => value?.cf_inspector).sort()).toEqual(['Alice', 'Bob'])
  }, 30_000)

  it('undoes a shipment update by restoring the replaced item and purging the new item\'s custom field rows', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_shipment_item, key: 'inspector', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 2)

    const create = handler('sales.shipments.create')
    const created = await create.execute({
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[0], quantity: 2, customFields: { inspector: 'Alice' } }],
    }, buildCtx(em, scope)) as { shipmentId: string }
    const originalItem = await orm.em.fork().findOneOrFail(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    const originalItemId = originalItem.id

    const update = handler('sales.shipments.update')
    const updateInput = {
      id: created.shipmentId,
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[1], quantity: 1, customFields: { inspector: 'Carol' } }],
    }
    const prepareCtx = buildCtx(orm.em.fork(), scope)
    const before = await update.prepare!(updateInput, prepareCtx)
    const executeCtx = buildCtx(orm.em.fork(), scope)
    const updateResult = await update.execute(updateInput, executeCtx)
    const after = await update.captureAfter!(updateInput, updateResult, executeCtx)
    const log = await update.buildLog!({ snapshots: { ...before, after }, result: updateResult, ctx: executeCtx })
    const logEntry = serializeLog(log?.payload)

    const newItem = await orm.em.fork().findOneOrFail(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    const newItemId = newItem.id
    expect(newItemId).not.toBe(originalItemId)

    await update.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    const restoredItems = await afterUndoEm.find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    expect(restoredItems).toHaveLength(1)
    expect(restoredItems[0].id).toBe(originalItemId)
    const restoredValues = await loadCustomFieldValues({
      em: afterUndoEm, entityId: E.sales.sales_shipment_item, recordIds: [originalItemId], tenantFallbacks: [scope.tenantId],
    })
    expect(restoredValues[originalItemId]?.cf_inspector).toBe('Alice')
    // The item the update created, and its custom field row, must not survive the undo.
    expect(await afterUndoEm.find(CustomFieldValue, { recordId: newItemId })).toHaveLength(0)
  }, 30_000)

  it('undoes a payment create by deleting the payment and purging its allocations\' custom field rows', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_payment_allocation, key: 'memo', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const create = handler('sales.payments.create')
    const input = {
      orderId,
      ...scope,
      amount: 70,
      currencyCode: 'USD',
      allocations: [
        { orderId, amount: 30, currencyCode: 'USD', customFields: { memo: 'first tranche' } },
        { orderId, amount: 40, currencyCode: 'USD', customFields: { memo: 'second tranche' } },
      ],
    }
    const ctx = buildCtx(em, scope)
    const result = await create.execute(input, ctx) as { paymentId: string }
    const after = await create.captureAfter!(input, result, ctx)
    const log = await create.buildLog!({ snapshots: { after }, result, ctx })
    const logEntry = serializeLog(log?.payload)

    const allocationsBeforeUndo = await orm.em.fork().find(salesEntities.SalesPaymentAllocation, { payment: result.paymentId })
    expect(allocationsBeforeUndo).toHaveLength(2)
    const allocationIds = allocationsBeforeUndo.map((allocation) => allocation.id)

    await create.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    expect(await afterUndoEm.find(salesEntities.SalesPayment, { id: result.paymentId })).toHaveLength(0)
    expect(await afterUndoEm.find(salesEntities.SalesPaymentAllocation, { payment: result.paymentId })).toHaveLength(0)
    expect(await afterUndoEm.find(CustomFieldValue, { recordId: { $in: allocationIds } })).toHaveLength(0)
  }, 30_000)

  it('undoes a payment update by restoring the replaced allocation and purging the new allocation\'s custom field rows', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_payment_allocation, key: 'memo', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const create = handler('sales.payments.create')
    const created = await create.execute({
      orderId,
      ...scope,
      amount: 10,
      currencyCode: 'USD',
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'original' } }],
    }, buildCtx(em, scope)) as { paymentId: string }
    const originalAllocation = await orm.em.fork().findOneOrFail(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    const originalAllocationId = originalAllocation.id

    const update = handler('sales.payments.update')
    const updateInput = {
      id: created.paymentId,
      ...scope,
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'replaced' } }],
    }
    const prepareCtx = buildCtx(orm.em.fork(), scope)
    const before = await update.prepare!(updateInput, prepareCtx)
    const executeCtx = buildCtx(orm.em.fork(), scope)
    const updateResult = await update.execute(updateInput, executeCtx)
    const after = await update.captureAfter!(updateInput, updateResult, executeCtx)
    const log = await update.buildLog!({ snapshots: { ...before, after }, result: updateResult, ctx: executeCtx })
    const logEntry = serializeLog(log?.payload)

    const newAllocation = await orm.em.fork().findOneOrFail(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    const newAllocationId = newAllocation.id
    expect(newAllocationId).not.toBe(originalAllocationId)

    await update.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    const restoredAllocations = await afterUndoEm.find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    expect(restoredAllocations).toHaveLength(1)
    expect(restoredAllocations[0].id).toBe(originalAllocationId)
    const restoredValues = await loadCustomFieldValues({
      em: afterUndoEm, entityId: E.sales.sales_payment_allocation, recordIds: [originalAllocationId], tenantFallbacks: [scope.tenantId],
    })
    expect(restoredValues[originalAllocationId]?.cf_memo).toBe('original')
    expect(await afterUndoEm.find(CustomFieldValue, { recordId: newAllocationId })).toHaveLength(0)
  }, 30_000)

  it('creates a shipment with two custom-field forms through the real POST/PUT routes, including an explicit empty entries array', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_shipment_item, key: 'inspector', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 2)

    const { POST, PUT } = await import('../../api/shipments/route')
    installRouteFixture(orm.em.fork(), scope)

    const createResponse = await POST(jsonRequest('http://localhost/api/sales/shipments', 'POST', {
      orderId,
      items: [
        { orderLineId: lineIds[0], quantity: 2, customFields: { inspector: 'Alice' } },
        // Explicit empty entries array — the #10904 round-2 review finding:
        // must normalize to "no custom fields", not fail validation.
        { orderLineId: lineIds[1], quantity: 1, customFields: [] },
      ],
    }))
    expect(createResponse.status).toBe(201)
    const { id: shipmentId } = await createResponse.json() as { id: string }

    const readEm = orm.em.fork()
    const items = await readEm.find(salesEntities.SalesShipmentItem, { shipment: shipmentId })
    expect(items).toHaveLength(2)
    const byOrderLine = new Map(items.map((item) => [
      typeof item.orderLine === 'string' ? item.orderLine : item.orderLine.id,
      item.id,
    ]))
    const firstItemId = byOrderLine.get(lineIds[0])!
    const secondItemId = byOrderLine.get(lineIds[1])!
    const values = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_shipment_item, recordIds: [firstItemId, secondItemId], tenantFallbacks: [scope.tenantId] })
    expect(values[firstItemId]?.cf_inspector).toBe('Alice')
    expect(values[secondItemId]?.cf_inspector).toBeUndefined()

    installRouteFixture(orm.em.fork(), scope)
    const updateResponse = await PUT(jsonRequest('http://localhost/api/sales/shipments', 'PUT', {
      id: shipmentId,
      orderId,
      items: [{ orderLineId: lineIds[1], quantity: 1, customFields: { inspector: 'Carol' } }],
    }))
    expect(updateResponse.status).toBe(200)

    const afterUpdateEm = orm.em.fork()
    const itemsAfterUpdate = await afterUpdateEm.find(salesEntities.SalesShipmentItem, { shipment: shipmentId })
    expect(itemsAfterUpdate).toHaveLength(1)
    const remainingItemId = itemsAfterUpdate[0].id
    expect(remainingItemId).not.toBe(firstItemId)
    const valuesAfterUpdate = await loadCustomFieldValues({ em: afterUpdateEm, entityId: E.sales.sales_shipment_item, recordIds: [remainingItemId], tenantFallbacks: [scope.tenantId] })
    expect(valuesAfterUpdate[remainingItemId]?.cf_inspector).toBe('Carol')
    // The replaced item's custom field row must not survive the PUT.
    expect(await afterUpdateEm.find(CustomFieldValue, { recordId: firstItemId })).toHaveLength(0)
  }, 30_000)

  it('creates and updates a payment with allocation custom fields through the real POST/PUT routes', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_payment_allocation, key: 'memo', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const { POST, PUT } = await import('../../api/payments/route')
    installRouteFixture(orm.em.fork(), scope)

    const createResponse = await POST(jsonRequest('http://localhost/api/sales/payments', 'POST', {
      orderId,
      amount: 70,
      currencyCode: 'USD',
      allocations: [
        { orderId, amount: 30, currencyCode: 'USD', customFields: { memo: 'first tranche' } },
        { orderId, amount: 40, currencyCode: 'USD', customFields: [] },
      ],
    }))
    expect(createResponse.status).toBe(201)
    const { id: paymentId } = await createResponse.json() as { id: string }

    const readEm = orm.em.fork()
    const allocations = await readEm.find(salesEntities.SalesPaymentAllocation, { payment: paymentId })
    expect(allocations).toHaveLength(2)
    const byAmount = new Map(allocations.map((allocation) => [String(Number(allocation.amount)), allocation.id]))
    const firstAllocationId = byAmount.get('30')!
    const secondAllocationId = byAmount.get('40')!
    const values = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_payment_allocation, recordIds: [firstAllocationId, secondAllocationId], tenantFallbacks: [scope.tenantId] })
    expect(values[firstAllocationId]?.cf_memo).toBe('first tranche')
    expect(values[secondAllocationId]?.cf_memo).toBeUndefined()

    installRouteFixture(orm.em.fork(), scope)
    const updateResponse = await PUT(jsonRequest('http://localhost/api/sales/payments', 'PUT', {
      id: paymentId,
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'replaced' } }],
    }))
    expect(updateResponse.status).toBe(200)

    const afterUpdateEm = orm.em.fork()
    const allocationsAfterUpdate = await afterUpdateEm.find(salesEntities.SalesPaymentAllocation, { payment: paymentId })
    expect(allocationsAfterUpdate).toHaveLength(1)
    const remainingAllocationId = allocationsAfterUpdate[0].id
    const valuesAfterUpdate = await loadCustomFieldValues({ em: afterUpdateEm, entityId: E.sales.sales_payment_allocation, recordIds: [remainingAllocationId], tenantFallbacks: [scope.tenantId] })
    expect(valuesAfterUpdate[remainingAllocationId]?.cf_memo).toBe('replaced')
    expect(await afterUpdateEm.find(CustomFieldValue, { recordId: { $in: [firstAllocationId, secondAllocationId] } })).toHaveLength(0)
  }, 30_000)

  it('undoes a payment create by deleting the payment, and redo restores both allocations with their custom field values (#10904 re-review)', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_payment_allocation, key: 'memo', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const create = handler('sales.payments.create')
    const input = {
      orderId,
      ...scope,
      amount: 70,
      currencyCode: 'USD',
      allocations: [
        { orderId, amount: 30, currencyCode: 'USD', customFields: { memo: 'first tranche' } },
        { orderId, amount: 40, currencyCode: 'USD', customFields: { memo: 'second tranche' } },
      ],
    }
    const ctx = buildCtx(em, scope)
    const result = await create.execute(input, ctx) as { paymentId: string }
    const after = await create.captureAfter!(input, result, ctx)
    const log = await create.buildLog!({ snapshots: { after }, result, ctx })
    const logEntry = serializeLog(log?.payload)

    const allocationsBeforeUndo = await orm.em.fork().find(salesEntities.SalesPaymentAllocation, { payment: result.paymentId })
    expect(allocationsBeforeUndo).toHaveLength(2)
    const allocationIds = allocationsBeforeUndo.map((allocation) => allocation.id).sort()

    await create.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    expect(await afterUndoEm.find(salesEntities.SalesPayment, { id: result.paymentId })).toHaveLength(0)
    expect(await afterUndoEm.find(salesEntities.SalesPaymentAllocation, { payment: result.paymentId })).toHaveLength(0)
    expect(await afterUndoEm.find(CustomFieldValue, { recordId: { $in: allocationIds } })).toHaveLength(0)

    if (!create.redo) throw new Error('[internal] sales.payments.create has no redo')
    await create.redo({ ctx: buildCtx(orm.em.fork(), scope), logEntry })

    const afterRedoEm = orm.em.fork()
    const restoredAllocations = await afterRedoEm.find(salesEntities.SalesPaymentAllocation, { payment: result.paymentId })
    expect(restoredAllocations.map((allocation) => allocation.id).sort()).toEqual(allocationIds)
    const restoredValues = await loadCustomFieldValues({
      em: afterRedoEm, entityId: E.sales.sales_payment_allocation, recordIds: allocationIds, tenantFallbacks: [scope.tenantId],
    })
    expect(Object.values(restoredValues).map((value) => value?.cf_memo).sort()).toEqual(['first tranche', 'second tranche'])
  }, 30_000)

  it('redoes a shipment update after undo by re-applying it, replacing the restored item again (#10904 re-review)', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_shipment_item, key: 'inspector', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 2)

    const create = handler('sales.shipments.create')
    const created = await create.execute({
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[0], quantity: 2, customFields: { inspector: 'Alice' } }],
    }, buildCtx(em, scope)) as { shipmentId: string }
    const originalItem = await orm.em.fork().findOneOrFail(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    const originalItemId = originalItem.id

    const update = handler('sales.shipments.update')
    const updateInput = {
      id: created.shipmentId,
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[1], quantity: 1, customFields: { inspector: 'Carol' } }],
    }
    const prepareCtx = buildCtx(orm.em.fork(), scope)
    const before = await update.prepare!(updateInput, prepareCtx)
    const executeCtx = buildCtx(orm.em.fork(), scope)
    const updateResult = await update.execute(updateInput, executeCtx)
    const after = await update.captureAfter!(updateInput, updateResult, executeCtx)
    const log = await update.buildLog!({ snapshots: { ...before, after }, result: updateResult, ctx: executeCtx })
    const logEntry = serializeLog(log?.payload)

    await update.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    const restoredItems = await afterUndoEm.find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    expect(restoredItems).toHaveLength(1)
    expect(restoredItems[0].id).toBe(originalItemId)

    // The update command has no dedicated `redo`, so the command bus's legacy
    // replay path re-runs `execute` with the original input (#10904 re-review).
    await update.execute(updateInput, buildCtx(orm.em.fork(), scope))

    const afterRedoEm = orm.em.fork()
    const redoItems = await afterRedoEm.find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    expect(redoItems).toHaveLength(1)
    const redoItemId = redoItems[0].id
    const redoValues = await loadCustomFieldValues({
      em: afterRedoEm, entityId: E.sales.sales_shipment_item, recordIds: [redoItemId], tenantFallbacks: [scope.tenantId],
    })
    expect(redoValues[redoItemId]?.cf_inspector).toBe('Carol')
    // The item the undo restored must not survive the redo.
    expect(await afterRedoEm.find(CustomFieldValue, { recordId: originalItemId })).toHaveLength(0)
  }, 30_000)

  it('redoes a payment update after undo by re-applying it, replacing the restored allocation again (#10904 re-review)', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_payment_allocation, key: 'memo', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const create = handler('sales.payments.create')
    const created = await create.execute({
      orderId,
      ...scope,
      amount: 10,
      currencyCode: 'USD',
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'original' } }],
    }, buildCtx(em, scope)) as { paymentId: string }
    const originalAllocation = await orm.em.fork().findOneOrFail(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    const originalAllocationId = originalAllocation.id

    const update = handler('sales.payments.update')
    const updateInput = {
      id: created.paymentId,
      ...scope,
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'replaced' } }],
    }
    const prepareCtx = buildCtx(orm.em.fork(), scope)
    const before = await update.prepare!(updateInput, prepareCtx)
    const executeCtx = buildCtx(orm.em.fork(), scope)
    const updateResult = await update.execute(updateInput, executeCtx)
    const after = await update.captureAfter!(updateInput, updateResult, executeCtx)
    const log = await update.buildLog!({ snapshots: { ...before, after }, result: updateResult, ctx: executeCtx })
    const logEntry = serializeLog(log?.payload)

    await update.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    const restoredAllocations = await afterUndoEm.find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    expect(restoredAllocations).toHaveLength(1)
    expect(restoredAllocations[0].id).toBe(originalAllocationId)

    // The update command has no dedicated `redo`, so the command bus's legacy
    // replay path re-runs `execute` with the original input (#10904 re-review).
    await update.execute(updateInput, buildCtx(orm.em.fork(), scope))

    const afterRedoEm = orm.em.fork()
    const redoAllocations = await afterRedoEm.find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    expect(redoAllocations).toHaveLength(1)
    const redoAllocationId = redoAllocations[0].id
    const redoValues = await loadCustomFieldValues({
      em: afterRedoEm, entityId: E.sales.sales_payment_allocation, recordIds: [redoAllocationId], tenantFallbacks: [scope.tenantId],
    })
    expect(redoValues[redoAllocationId]?.cf_memo).toBe('replaced')
    expect(await afterRedoEm.find(CustomFieldValue, { recordId: originalAllocationId })).toHaveLength(0)
  }, 30_000)

  it('deletes a shipment, undo restores it with its item and custom fields, and redo removes it again (#10904 re-review)', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_shipment_item, key: 'inspector', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId, lineIds } = await createOrderWithLines(em, scope, 1)

    const create = handler('sales.shipments.create')
    const created = await create.execute({
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[0], quantity: 1, customFields: { inspector: 'Alice' } }],
    }, buildCtx(em, scope)) as { shipmentId: string }
    const originalItem = await orm.em.fork().findOneOrFail(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    const originalItemId = originalItem.id

    const deleteShipment = handler('sales.shipments.delete')
    const deleteInput = { id: created.shipmentId, orderId, ...scope }
    const prepareCtx = buildCtx(orm.em.fork(), scope)
    const before = await deleteShipment.prepare!(deleteInput, prepareCtx)
    await deleteShipment.execute(deleteInput, buildCtx(orm.em.fork(), scope))
    const log = await deleteShipment.buildLog!({ snapshots: before, result: { shipmentId: created.shipmentId }, ctx: prepareCtx })
    const logEntry = serializeLog(log?.payload)

    const afterDeleteEm = orm.em.fork()
    expect(await afterDeleteEm.find(salesEntities.SalesShipment, { id: created.shipmentId })).toHaveLength(0)
    expect(await afterDeleteEm.find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })).toHaveLength(0)
    expect(await afterDeleteEm.find(CustomFieldValue, { recordId: originalItemId })).toHaveLength(0)

    await deleteShipment.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    const restoredItems = await afterUndoEm.find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    expect(restoredItems).toHaveLength(1)
    expect(restoredItems[0].id).toBe(originalItemId)
    const restoredValues = await loadCustomFieldValues({
      em: afterUndoEm, entityId: E.sales.sales_shipment_item, recordIds: [originalItemId], tenantFallbacks: [scope.tenantId],
    })
    expect(restoredValues[originalItemId]?.cf_inspector).toBe('Alice')

    // The delete command has no dedicated `redo`, so the command bus's legacy
    // replay path re-runs `execute` with the original input (#10904 re-review).
    await deleteShipment.execute(deleteInput, buildCtx(orm.em.fork(), scope))

    const afterRedoEm = orm.em.fork()
    expect(await afterRedoEm.find(salesEntities.SalesShipment, { id: created.shipmentId })).toHaveLength(0)
    expect(await afterRedoEm.find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })).toHaveLength(0)
    expect(await afterRedoEm.find(CustomFieldValue, { recordId: originalItemId })).toHaveLength(0)
  }, 30_000)

  it('deletes a payment, undo restores it with its allocation and custom fields, and redo removes it again (#10904 re-review)', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    em.create(CustomFieldDef, {
      ...scope, entityId: E.sales.sales_payment_allocation, key: 'memo', kind: 'text', isActive: true,
    })
    await em.flush()
    const { orderId } = await createOrderWithLines(em, scope, 1)

    const create = handler('sales.payments.create')
    const created = await create.execute({
      orderId,
      ...scope,
      amount: 10,
      currencyCode: 'USD',
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'original' } }],
    }, buildCtx(em, scope)) as { paymentId: string }
    const originalAllocation = await orm.em.fork().findOneOrFail(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    const originalAllocationId = originalAllocation.id

    const deletePayment = handler('sales.payments.delete')
    const deleteInput = { id: created.paymentId, ...scope }
    const prepareCtx = buildCtx(orm.em.fork(), scope)
    const before = await deletePayment.prepare!(deleteInput, prepareCtx)
    await deletePayment.execute(deleteInput, buildCtx(orm.em.fork(), scope))
    const log = await deletePayment.buildLog!({ snapshots: before, result: { paymentId: created.paymentId }, ctx: prepareCtx })
    const logEntry = serializeLog(log?.payload)

    const afterDeleteEm = orm.em.fork()
    expect(await afterDeleteEm.find(salesEntities.SalesPayment, { id: created.paymentId })).toHaveLength(0)
    expect(await afterDeleteEm.find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })).toHaveLength(0)
    expect(await afterDeleteEm.find(CustomFieldValue, { recordId: originalAllocationId })).toHaveLength(0)

    await deletePayment.undo!({ logEntry, ctx: buildCtx(orm.em.fork(), scope) })

    const afterUndoEm = orm.em.fork()
    const restoredAllocations = await afterUndoEm.find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    expect(restoredAllocations).toHaveLength(1)
    expect(restoredAllocations[0].id).toBe(originalAllocationId)
    const restoredValues = await loadCustomFieldValues({
      em: afterUndoEm, entityId: E.sales.sales_payment_allocation, recordIds: [originalAllocationId], tenantFallbacks: [scope.tenantId],
    })
    expect(restoredValues[originalAllocationId]?.cf_memo).toBe('original')

    // The delete command has no dedicated `redo`, so the command bus's legacy
    // replay path re-runs `execute` with the original input (#10904 re-review).
    await deletePayment.execute(deleteInput, buildCtx(orm.em.fork(), scope))

    const afterRedoEm = orm.em.fork()
    expect(await afterRedoEm.find(salesEntities.SalesPayment, { id: created.paymentId })).toHaveLength(0)
    expect(await afterRedoEm.find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })).toHaveLength(0)
    expect(await afterRedoEm.find(CustomFieldValue, { recordId: originalAllocationId })).toHaveLength(0)
  }, 30_000)
})
