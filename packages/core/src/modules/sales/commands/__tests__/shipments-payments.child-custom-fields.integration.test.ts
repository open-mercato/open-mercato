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
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { E } from '#generated/entities.ids.generated'
import * as salesEntities from '../../data/entities'
import '../shipments'
import '../payments'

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

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

// Every exported entity class from the module, so every relation target
// (SalesChannel, SalesShippingMethod, SalesPaymentMethod, SalesInvoice, ...)
// is registered without hand-enumerating the full ManyToOne/OneToMany graph.
const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)

function buildCtx(em: EntityManager, scope: { tenantId: string; organizationId: string }, request?: Request) {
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
    request: request ?? null,
  }
}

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
    }, ctx as any) as { shipmentId: string }

    const readEm = orm.em.fork()
    const items = await readEm.find(salesEntities.SalesShipmentItem, { shipment: result.shipmentId })
    expect(items).toHaveLength(2)
    const itemIds = items.map((item) => item.id)
    const values = await loadCustomFieldValues({ em: readEm, entityId: E.sales.sales_shipment_item, recordIds: itemIds, tenantFallbacks: [scope.tenantId] })

    const byOrderLine = new Map(items.map((item) => [
      typeof item.orderLine === 'string' ? item.orderLine : (item.orderLine as any).id,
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
    }, buildCtx(em, scope) as any) as { shipmentId: string }

    const before = await orm.em.fork().find(salesEntities.SalesShipmentItem, { shipment: created.shipmentId })
    expect(before).toHaveLength(1)
    const staleItemId = before[0].id

    await update.execute({
      id: created.shipmentId,
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[1], quantity: 1, customFields: { inspector: 'Carol' } }],
    }, buildCtx(orm.em.fork(), scope) as any)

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
    }, buildCtx(em, scope) as any) as { paymentId: string }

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
    }, buildCtx(em, scope) as any) as { paymentId: string }

    const before = await orm.em.fork().find(salesEntities.SalesPaymentAllocation, { payment: created.paymentId })
    expect(before).toHaveLength(1)
    const staleAllocationId = before[0].id

    await update.execute({
      id: created.paymentId,
      ...scope,
      allocations: [{ orderId, amount: 10, currencyCode: 'USD', customFields: { memo: 'replaced' } }],
    }, buildCtx(orm.em.fork(), scope) as any)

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
    }, buildCtx(orm.em.fork(), scope, staleRequest) as any)).rejects.toMatchObject({ status: 409 })

    const itemsForOrder = await orm.em.fork().find(salesEntities.SalesShipment, { order: orderId })
    expect(itemsForOrder).toHaveLength(0)

    const freshRequest = new Request('http://localhost/api/sales/shipments', {
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: freshUpdatedAt },
    })
    const created = await create.execute({
      orderId,
      ...scope,
      items: [{ orderLineId: lineIds[0], quantity: 1, customFields: { inspector: 'persists-now' } }],
    }, buildCtx(orm.em.fork(), scope, freshRequest) as any) as { shipmentId: string }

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
    }, buildCtx(orm.em.fork(), orgA) as any) as { shipmentId: string }
    const resultB = await create.execute({
      orderId: orderB,
      ...orgB,
      items: [{ orderLineId: linesB[0], quantity: 1, customFields: { warehouse: 'WH-B' } }],
    }, buildCtx(orm.em.fork(), orgB) as any) as { shipmentId: string }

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
})
