import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import { hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import { listActionLogs } from '@open-mercato/core/modules/audit_logs/__integration__/helpers/auditLogsApi'

export const integrationMeta = { dependsOnModules: ['audit_logs'] }

/**
 * TC-SALES-ATOMIC-VERIFY: backward-compatibility & data-safety verification for the
 * atomic-write refactors on the sales module.
 *
 * Covers, against the live API:
 *  - Order/quote header + line + adjustment field fidelity (set -> read) and parent totals recalc
 *  - PUT-update field round-trip for orders and quotes (uses the documentUpdate `comment` field)
 *  - Quote convert-to-order (PR #2347): lines/adjustments/totals carry over, source quote is consumed
 *  - Payment create/update (PR #2355): payment fields persist and the command-returned orderTotals stay consistent
 *  - Undo round-trip via x-om-operation header + /api/audit_logs/audit-logs/actions/undo:
 *      order create, order-line upsert, and order update
 *
 * Each `data:read` decimal field is serialized by the API as a fixed-scale string
 * (e.g. "100.0000"), so numeric assertions parse with Number().
 */

const SALES_UNDO_PATH = '/api/audit_logs/audit-logs/actions/undo'

async function loadSalesRuntime() {
  if (process.env.OM_INTEGRATION_TEST !== 'true' || !process.env.DATABASE_URL) {
    throw new Error('[internal] Sales event integration requires the isolated CLI test environment')
  }

  return withNextRuntime(async () => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await bootstrapFromAppRoot(resolveAppRoot())
    const [accept, convert, bus, database, entities] = await Promise.all([
      importFromAppRuntime<typeof import('../api/quotes/accept/route')>(
        '@open-mercato/core/modules/sales/api/quotes/accept/route',
      ),
      importFromAppRuntime<typeof import('../api/quotes/convert/route')>(
        '@open-mercato/core/modules/sales/api/quotes/convert/route',
      ),
      importFromAppRuntime<typeof import('@open-mercato/events/bus')>('@open-mercato/events/bus'),
      importFromAppRuntime<typeof import('@open-mercato/shared/lib/db/mikro')>('@open-mercato/shared/lib/db/mikro'),
      importFromAppRuntime<typeof import('../data/entities')>('@open-mercato/core/modules/sales/data/entities'),
    ])
    return { accept, convert, bus, database, entities }
  })
}

function recordOrderCreated(
  bus: Awaited<ReturnType<typeof loadSalesRuntime>>['bus'],
  orderId: string,
) {
  const events: unknown[] = []
  const stop = bus.registerGlobalEventTap(async (event, payload, options) => {
    if (event !== 'sales.order.created' || !payload || typeof payload !== 'object'
      || !('id' in payload) || payload.id !== orderId) return
    const { tenantId, organizationId } = payload as Record<string, unknown>
    const { rowCount } = await withClient((client) => client.query(
      'select id from sales_orders where id = $1 and tenant_id = $2 and organization_id = $3',
      [orderId, options?.tenantId, options?.organizationId],
    ))
    events.push({
      id: payload.id,
      tenantId,
      organizationId,
      envelopeTenantId: options?.tenantId,
      envelopeOrganizationId: options?.organizationId,
      committed: rowCount === 1,
    })
  })
  return { events, stop }
}

function expectedOrderCreated(orderId: string, scope: ReturnType<typeof getTokenScope>) {
  return {
    id: orderId,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    envelopeTenantId: scope.tenantId,
    envelopeOrganizationId: scope.organizationId,
    committed: true,
  }
}

function postSalesRoute(path: string, data: object, token?: string) {
  const url = new URL(path, process.env.BASE_URL)
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: url.origin,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(data),
  })
}

type JsonRecord = Record<string, unknown>

async function readJson(response: APIResponse): Promise<JsonRecord> {
  const raw = await response.text()
  if (!raw) return {}
  try {
    return JSON.parse(raw) as JsonRecord
  } catch {
    return {}
  }
}

function parseUndoToken(response: APIResponse): string | null {
  const header = response.headers()['x-om-operation'] ?? ''
  if (!header.startsWith('omop:')) return null
  try {
    const decoded = JSON.parse(decodeURIComponent(header.slice(5))) as { undoToken?: unknown }
    return typeof decoded.undoToken === 'string' ? decoded.undoToken : null
  } catch {
    return null
  }
}

function num(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim().length) return Number(value)
  return Number.NaN
}

async function readSingleDocument(
  request: APIRequestContext,
  token: string,
  resource: 'orders' | 'quotes',
  id: string,
): Promise<JsonRecord> {
  const response = await apiRequest(request, 'GET', `/api/sales/${resource}?id=${encodeURIComponent(id)}`, { token })
  expect(response.status(), `GET /api/sales/${resource}?id should be 200`).toBe(200)
  const body = await readJson(response)
  const items = Array.isArray(body.items) ? (body.items as JsonRecord[]) : []
  return items[0] ?? {}
}

async function listChildItems(
  request: APIRequestContext,
  token: string,
  resource: 'order-lines' | 'order-adjustments' | 'quote-lines' | 'quote-adjustments' | 'payments',
  query: string,
): Promise<JsonRecord[]> {
  const response = await apiRequest(request, 'GET', `/api/sales/${resource}?${query}`, { token })
  expect(response.status(), `GET /api/sales/${resource} should be 200`).toBe(200)
  const body = await readJson(response)
  return Array.isArray(body.items) ? (body.items as JsonRecord[]) : []
}

async function runUndo(request: APIRequestContext, token: string, undoToken: string): Promise<void> {
  const response = await apiRequest(request, 'POST', SALES_UNDO_PATH, { token, data: { undoToken } })
  expect(response.status(), `POST ${SALES_UNDO_PATH} should be 200`).toBe(200)
  const body = await readJson(response)
  expect(body.ok, 'undo response should report ok: true').toBe(true)
}

async function unwindOrderActionsThroughCreate(
  request: APIRequestContext,
  token: string,
  orderId: string,
  createUndoToken: string,
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await apiRequest(request, 'POST', SALES_UNDO_PATH, {
      token,
      data: { undoToken: createUndoToken },
    })
    if (response.status() === 200) {
      const body = await readJson(response)
      expect(body.ok, 'order-create undo response should report ok: true').toBe(true)
      return
    }

    const responseBody = await readJson(response)
    if (response.status() === 409) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      continue
    }
    expect(responseBody.error, 'create undo should only wait behind a newer order action').toBe(
      'Undo token not available',
    )
    const logs = await listActionLogs(request, token, {
      resourceKind: 'sales.order',
      resourceId: orderId,
      pageSize: 100,
    })
    expect(logs.status, 'order action-log lookup should return 200').toBe(200)
    const latest = logs.body?.items.find(
      (item) => item.executionState === 'done' && typeof item.undoToken === 'string',
    )
    expect(latest, 'a newer undoable order action should be available').toBeDefined()
    expect(latest?.undoToken, 'the newer order action should differ from the create action').not.toBe(
      createUndoToken,
    )
    await runUndo(request, token, latest!.undoToken!)
  }

  throw new Error('[internal] order creation remained blocked behind newer undoable actions')
}

test.describe('TC-SALES-ATOMIC-VERIFY: atomic-write backward-compat & data safety', () => {
  test('order: header/line/adjustment field fidelity, totals recalc, and PUT update round-trip', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let orderId: string | null = null

    try {
      const createResponse = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { currencyCode: 'USD', customerReference: `ATOMIC-ORD-${stamp}` , lines: [{ currencyCode: 'USD', quantity: 1, name: 'QA seed line', unitPriceNet: 0, unitPriceGross: 0 }] },
      })
      expect(createResponse.status(), 'POST /api/sales/orders should be 201').toBe(201)
      const created = await readJson(createResponse)
      orderId = typeof created.id === 'string' ? created.id : null
      expect(orderId, 'order create should return id').toBeTruthy()

      // Header fields round-trip on read.
      const afterCreate = await readSingleDocument(request, token, 'orders', orderId!)
      expect(afterCreate.currencyCode).toBe('USD')
      expect(afterCreate.customerReference).toBe(`ATOMIC-ORD-${stamp}`)
      expect(afterCreate.orderNumber, 'order should receive a generated number').toBeTruthy()

      // Add a line.
      const lineResponse = await apiRequest(request, 'POST', '/api/sales/order-lines', {
        token,
        data: {
          orderId: orderId!,
          currencyCode: 'USD',
          quantity: 3,
          name: `ATOMIC line ${stamp}`,
          unitPriceNet: 100,
          unitPriceGross: 123,
        },
      })
      expect(lineResponse.status(), 'POST /api/sales/order-lines should be 201').toBe(201)
      const lineBody = await readJson(lineResponse)
      const lineId = typeof lineBody.id === 'string' ? lineBody.id : null
      expect(lineId, 'order line create should return id').toBeTruthy()

      // Add an order-scoped surcharge adjustment.
      const adjustmentResponse = await apiRequest(request, 'POST', '/api/sales/order-adjustments', {
        token,
        data: {
          orderId: orderId!,
          kind: 'surcharge',
          label: `ATOMIC fee ${stamp}`,
          amountNet: 10,
          amountGross: 12,
          currencyCode: 'USD',
        },
      })
      expect(adjustmentResponse.status(), 'POST /api/sales/order-adjustments should be 201').toBe(201)

      // Line fields round-trip (decimals come back as fixed-scale strings).
      // The order was created with a zero-priced seed line (issue #4021 requires
      // at least one line at creation), so the added line is the second line here.
      const lines = await listChildItems(request, token, 'order-lines', `orderId=${encodeURIComponent(orderId!)}`)
      expect(lines.length).toBe(2)
      const line = lines.find((candidate) => candidate.id === lineId)!
      expect(line, 'added line should be present').toBeTruthy()
      expect(line.name).toBe(`ATOMIC line ${stamp}`)
      expect(num(line.quantity)).toBe(3)
      expect(num(line.unit_price_net)).toBe(100)
      expect(num(line.unit_price_gross)).toBe(123)
      expect(num(line.total_net_amount)).toBe(300) // 3 * 100

      // Adjustment fields round-trip.
      const adjustments = await listChildItems(
        request,
        token,
        'order-adjustments',
        `orderId=${encodeURIComponent(orderId!)}`,
      )
      expect(adjustments.length).toBe(1)
      const adjustment = adjustments[0]
      expect(adjustment.kind).toBe('surcharge')
      expect(adjustment.label).toBe(`ATOMIC fee ${stamp}`)
      expect(num(adjustment.amount_net)).toBe(10)
      expect(num(adjustment.amount_gross)).toBe(12)

      // Parent totals recalc on read: subtotal = line + surcharge, surcharge bucket isolated.
      const afterChildren = await readSingleDocument(request, token, 'orders', orderId!)
      expect(afterChildren.lineItemCount).toBe(2) // zero-priced seed line (#4021) + added line
      expect(num(afterChildren.subtotalNetAmount)).toBe(310) // 300 line + 10 surcharge
      expect(num(afterChildren.subtotalGrossAmount)).toBe(312) // 300 line + 12 surcharge
      expect(num(afterChildren.surchargeTotalAmount)).toBe(10)
      expect(num(afterChildren.grandTotalNetAmount)).toBe(310)
      expect(num(afterChildren.grandTotalGrossAmount)).toBe(312)
      expect(num(afterChildren.outstandingAmount)).toBe(312)

      // PUT-update header field round-trip. The document update contract uses the
      // singular `comment` field (mapped to the persisted `comments` column) and
      // `customerReference`; `comments`/`validUntil` are not part of the update schema.
      const updateResponse = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token,
        data: { id: orderId!, comment: `updated ${stamp}`, customerReference: `ATOMIC-ORD-UPD-${stamp}` },
      })
      expect(updateResponse.status(), 'PUT /api/sales/orders should be 200').toBe(200)

      const afterUpdate = await readSingleDocument(request, token, 'orders', orderId!)
      expect(afterUpdate.comment).toBe(`updated ${stamp}`)
      expect(afterUpdate.customerReference).toBe(`ATOMIC-ORD-UPD-${stamp}`)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('quote: header/line/adjustment field fidelity, totals recalc, and PUT update round-trip', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let quoteId: string | null = null

    try {
      const createResponse = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: { currencyCode: 'USD' },
      })
      expect(createResponse.status(), 'POST /api/sales/quotes should be 201').toBe(201)
      const created = await readJson(createResponse)
      quoteId = typeof created.id === 'string' ? created.id : null
      expect(quoteId, 'quote create should return id').toBeTruthy()

      const afterCreate = await readSingleDocument(request, token, 'quotes', quoteId!)
      expect(afterCreate.currencyCode).toBe('USD')
      expect(afterCreate.quoteNumber, 'quote should receive a generated number').toBeTruthy()

      const lineResponse = await apiRequest(request, 'POST', '/api/sales/quote-lines', {
        token,
        data: {
          quoteId: quoteId!,
          currencyCode: 'USD',
          quantity: 2,
          name: `ATOMIC quote line ${stamp}`,
          unitPriceNet: 50,
          unitPriceGross: 60,
        },
      })
      expect(lineResponse.status(), 'POST /api/sales/quote-lines should be 201').toBe(201)
      const lineBody = await readJson(lineResponse)
      const lineId = typeof lineBody.id === 'string' ? lineBody.id : null
      expect(lineId, 'quote line create should return id').toBeTruthy()

      const adjustmentResponse = await apiRequest(request, 'POST', '/api/sales/quote-adjustments', {
        token,
        data: {
          quoteId: quoteId!,
          kind: 'discount',
          label: `ATOMIC quote disc ${stamp}`,
          amountNet: 5,
          amountGross: 6,
          currencyCode: 'USD',
        },
      })
      expect(adjustmentResponse.status(), 'POST /api/sales/quote-adjustments should be 201').toBe(201)

      const lines = await listChildItems(request, token, 'quote-lines', `quoteId=${encodeURIComponent(quoteId!)}`)
      expect(lines.length).toBe(1)
      const line = lines[0]
      expect(line.id).toBe(lineId)
      expect(line.name).toBe(`ATOMIC quote line ${stamp}`)
      expect(num(line.quantity)).toBe(2)
      expect(num(line.unit_price_net)).toBe(50)
      expect(num(line.unit_price_gross)).toBe(60)
      expect(num(line.total_net_amount)).toBe(100) // 2 * 50

      const adjustments = await listChildItems(
        request,
        token,
        'quote-adjustments',
        `quoteId=${encodeURIComponent(quoteId!)}`,
      )
      expect(adjustments.length).toBe(1)
      const adjustment = adjustments[0]
      expect(adjustment.kind).toBe('discount')
      expect(adjustment.label).toBe(`ATOMIC quote disc ${stamp}`)
      expect(num(adjustment.amount_net)).toBe(5)
      expect(num(adjustment.amount_gross)).toBe(6)

      const afterChildren = await readSingleDocument(request, token, 'quotes', quoteId!)
      expect(afterChildren.lineItemCount).toBe(1)
      expect(num(afterChildren.discountTotalAmount)).toBe(5)
      expect(num(afterChildren.grandTotalNetAmount)).toBe(95) // 100 - 5 discount
      expect(num(afterChildren.grandTotalGrossAmount)).toBe(94) // 100 - 6 discount

      const updateResponse = await apiRequest(request, 'PUT', '/api/sales/quotes', {
        token,
        data: { id: quoteId!, comment: `quote updated ${stamp}`, customerReference: `ATOMIC-Q-UPD-${stamp}` },
      })
      expect(updateResponse.status(), 'PUT /api/sales/quotes should be 200').toBe(200)

      const afterUpdate = await readSingleDocument(request, token, 'quotes', quoteId!)
      expect(afterUpdate.comment).toBe(`quote updated ${stamp}`)
      expect(afterUpdate.customerReference).toBe(`ATOMIC-Q-UPD-${stamp}`)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('convert-to-order (PR #2347): lines/adjustments/totals carry over and source quote is consumed', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let quoteId: string | null = null
    let orderId: string | null = null

    try {
      const createResponse = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: { currencyCode: 'USD' },
      })
      expect(createResponse.status()).toBe(201)
      const created = await readJson(createResponse)
      quoteId = typeof created.id === 'string' ? created.id : null
      expect(quoteId).toBeTruthy()

      const lineResponse = await apiRequest(request, 'POST', '/api/sales/quote-lines', {
        token,
        data: {
          quoteId: quoteId!,
          currencyCode: 'USD',
          quantity: 2,
          name: `CONVERT item ${stamp}`,
          unitPriceNet: 50,
          unitPriceGross: 60,
        },
      })
      expect(lineResponse.status()).toBe(201)

      const adjustmentResponse = await apiRequest(request, 'POST', '/api/sales/quote-adjustments', {
        token,
        data: {
          quoteId: quoteId!,
          kind: 'discount',
          label: `CONVERT disc ${stamp}`,
          amountNet: 5,
          amountGross: 6,
          currencyCode: 'USD',
        },
      })
      expect(adjustmentResponse.status()).toBe(201)

      const beforeConvert = await readSingleDocument(request, token, 'quotes', quoteId!)
      const expectedGrandNet = num(beforeConvert.grandTotalNetAmount)
      const expectedGrandGross = num(beforeConvert.grandTotalGrossAmount)
      expect(expectedGrandNet).toBe(95)
      expect(expectedGrandGross).toBe(94)

      const runtime = await loadSalesRuntime()
      const capture = recordOrderCreated(runtime.bus, quoteId!)
      try {
        const convertResponse = await runtime.convert.POST(postSalesRoute('/api/sales/quotes/convert', {
          quoteId,
        }, token))
        expect(convertResponse.status, 'POST /api/sales/quotes/convert should be 200').toBe(200)
        const convertBody = await convertResponse.json() as { orderId?: string }
        orderId = convertBody.orderId ?? null
        expect(orderId, 'convert should return the order id').toBe(quoteId)
        expect(convertResponse.headers.get('x-om-operation')).toMatch(/^omop:/)
        expect(capture.events).toEqual([expectedOrderCreated(quoteId!, getTokenScope(token))])
      } finally {
        capture.stop()
      }

      // The resulting order carries the line over.
      const orderLines = await listChildItems(request, token, 'order-lines', `orderId=${encodeURIComponent(orderId!)}`)
      expect(orderLines.length).toBe(1)
      expect(orderLines[0].name).toBe(`CONVERT item ${stamp}`)
      expect(num(orderLines[0].quantity)).toBe(2)
      expect(num(orderLines[0].unit_price_net)).toBe(50)

      // ...and the adjustment.
      const orderAdjustments = await listChildItems(
        request,
        token,
        'order-adjustments',
        `orderId=${encodeURIComponent(orderId!)}`,
      )
      expect(orderAdjustments.length).toBe(1)
      expect(orderAdjustments[0].kind).toBe('discount')
      expect(num(orderAdjustments[0].amount_net)).toBe(5)

      // ...and totals match the source quote.
      const convertedOrder = await readSingleDocument(request, token, 'orders', orderId!)
      expect(convertedOrder.lineItemCount).toBe(1)
      expect(num(convertedOrder.discountTotalAmount)).toBe(5)
      expect(num(convertedOrder.grandTotalNetAmount)).toBe(expectedGrandNet)
      expect(num(convertedOrder.grandTotalGrossAmount)).toBe(expectedGrandGross)

      // The source quote is consumed by the conversion (no longer retrievable).
      const quoteAfter = await apiRequest(request, 'GET', `/api/sales/quotes?id=${encodeURIComponent(quoteId!)}`, {
        token,
      })
      expect(quoteAfter.status()).toBe(200)
      const quoteAfterBody = await readJson(quoteAfter)
      const remainingQuotes = Array.isArray(quoteAfterBody.items) ? quoteAfterBody.items : []
      expect(remainingQuotes.length, 'source quote should be consumed by conversion').toBe(0)

      // Clearing quoteId so cleanup does not try to delete the consumed quote.
      quoteId = null
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  for (const scenario of [
    { title: 'public quote acceptance delivers one committed order event', staff: false, rollback: false, status: 200 },
    { title: 'public quote acceptance discards effects on rollback', staff: false, rollback: true, status: 400 },
    { title: 'staff quote conversion discards effects on rollback', staff: true, rollback: true, status: 400 },
  ]) {
    test(scenario.title, async ({ request }) => {
      const { staff, rollback, status } = scenario
      test.slow()
      const token = await getAuthToken(request, 'admin')
      const scope = getTokenScope(token)
      const publicToken = randomUUID()
      const create = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: { currencyCode: 'USD' },
      })
      expect(create.status()).toBe(201)
      const { id: quoteId } = await create.json() as { id: string }
      expect(quoteId).toBeTruthy()

      try {
        const seeded = await withClient((client) => client.query(
          `update sales_quotes set acceptance_token = $1, status = 'sent'
           where id = $2 and tenant_id = $3 and organization_id = $4`,
          [hashAuthToken(publicToken), quoteId, scope.tenantId, scope.organizationId],
        ))
        expect(seeded.rowCount).toBe(1)

        const runtime = await loadSalesRuntime()
        const orm = await runtime.database.getOrm()
        const subscribers = orm.config.get('subscribers')
        let rollbackInjected = false
        const capture = recordOrderCreated(runtime.bus, quoteId)
        try {
          if (rollback) {
            orm.config.set('subscribers', [...subscribers, {
              async beforeTransactionCommit({ em }) {
                if (!await em.count(runtime.entities.SalesOrder, {
                  id: quoteId,
                  tenantId: scope.tenantId,
                  organizationId: scope.organizationId,
                })) return
                rollbackInjected = true
                throw new Error('[internal] Injected quote conversion commit failure')
              },
            }])
          }
          const response = staff
            ? await runtime.convert.POST(postSalesRoute('/api/sales/quotes/convert', { quoteId }, token))
            : await runtime.accept.POST(postSalesRoute('/api/sales/quotes/accept', { token: publicToken }))
          expect(response.status).toBe(status)
          if (rollback) {
            expect(rollbackInjected).toBe(true)
            expect(capture.events).toEqual([])
            const persisted = await withClient(async (client) => ({
              quotes: (await client.query<{ status: string }>(
                'select status from sales_quotes where id = $1 and tenant_id = $2 and organization_id = $3',
                [quoteId, scope.tenantId, scope.organizationId],
              )).rows,
              orders: (await client.query(
                'select id from sales_orders where id = $1 and tenant_id = $2 and organization_id = $3',
                [quoteId, scope.tenantId, scope.organizationId],
              )).rowCount,
              notifications: (await client.query(
                'select id from notifications where source_entity_id = $1 and tenant_id = $2 and organization_id = $3 and type = $4',
                [quoteId, scope.tenantId, scope.organizationId, 'sales.order.created'],
              )).rowCount,
            }))
            expect(persisted).toEqual({ quotes: [{ status: 'sent' }], orders: 0, notifications: 0 })
          } else {
            expect(await response.json()).toMatchObject({ orderId: quoteId })
            expect(capture.events).toEqual([expectedOrderCreated(quoteId, scope)])
            const notifications = await withClient((client) => client.query(
              'select id from notifications where source_entity_id = $1 and tenant_id = $2 and organization_id = $3 and type = $4',
              [quoteId, scope.tenantId, scope.organizationId, 'sales.order.created'],
            ))
            expect(notifications.rowCount).toBeGreaterThan(0)
          }
        } finally {
          capture.stop()
          if (rollback) orm.config.set('subscribers', subscribers)
        }
      } finally {
        await deleteSalesEntityIfExists(request, token, '/api/sales/orders', quoteId)
        await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
        await withClient((client) => client.query(
          'delete from notifications where source_entity_id = $1 and tenant_id = $2 and organization_id = $3 and type = $4',
          [quoteId, scope.tenantId, scope.organizationId, 'sales.order.created'],
        ))
      }
    })
  }

  test('payment (PR #2355): create/update field persistence and consistent order totals', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let orderId: string | null = null
    let paymentId: string | null = null

    try {
      const orderResponse = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { currencyCode: 'USD' , lines: [{ currencyCode: 'USD', quantity: 1, name: 'QA seed line', unitPriceNet: 0, unitPriceGross: 0 }] },
      })
      expect(orderResponse.status()).toBe(201)
      orderId = (await readJson(orderResponse)).id as string
      expect(orderId).toBeTruthy()

      // Give the order a grand total so payment math is meaningful.
      const lineResponse = await apiRequest(request, 'POST', '/api/sales/order-lines', {
        token,
        data: {
          orderId,
          currencyCode: 'USD',
          quantity: 1,
          name: `PAY line ${stamp}`,
          unitPriceNet: 100,
          unitPriceGross: 100,
        },
      })
      expect(lineResponse.status()).toBe(201)

      // Create a payment.
      const createResponse = await apiRequest(request, 'POST', '/api/sales/payments', {
        token,
        data: { orderId, amount: 40, currencyCode: 'USD', paymentReference: `PAY-${stamp}` },
      })
      expect(createResponse.status(), 'POST /api/sales/payments should be 201').toBe(201)
      const createBody = await readJson(createResponse)
      paymentId = typeof createBody.id === 'string' ? createBody.id : null
      expect(paymentId, 'payment create should return id').toBeTruthy()

      // The command-returned orderTotals are internally consistent:
      // outstanding = grandTotalGross - paid + refunded.
      const createTotals = (createBody.orderTotals ?? {}) as JsonRecord
      expect(num(createTotals.paidTotalAmount)).toBe(40)
      expect(num(createTotals.refundedTotalAmount)).toBe(0)
      expect(num(createTotals.outstandingAmount)).toBe(60) // 100 grand - 40 paid

      // Update the payment (amount + reference).
      const updateResponse = await apiRequest(request, 'PUT', '/api/sales/payments', {
        token,
        data: { id: paymentId!, amount: 75, currencyCode: 'USD', paymentReference: `PAY-UPD-${stamp}` },
      })
      expect(updateResponse.status(), 'PUT /api/sales/payments should be 200').toBe(200)
      const updateBody = await readJson(updateResponse)
      expect(updateBody.id).toBe(paymentId)

      // Payment fields persist (decimals serialized as fixed-scale strings).
      const payments = await listChildItems(request, token, 'payments', `orderId=${encodeURIComponent(orderId!)}`)
      expect(payments.length).toBe(1)
      const payment = payments[0]
      expect(payment.id).toBe(paymentId)
      expect(num(payment.amount)).toBe(75)
      expect(payment.payment_reference).toBe(`PAY-UPD-${stamp}`)
      expect(payment.order_id).toBe(orderId)
      expect(payment.currency_code).toBe('USD')

      // Order header totals reflect the recorded payment on read (#2455).
      // The single-document read recomputes display totals through the sales
      // calculation pipeline; the provider totals calculator must not reset the
      // payment totals back to the pre-payment snapshot.
      const order = await readSingleDocument(request, token, 'orders', orderId!)
      const grand = num(order.grandTotalGrossAmount)
      const paid = num(order.paidTotalAmount)
      const refunded = num(order.refundedTotalAmount)
      const outstanding = num(order.outstandingAmount)
      expect(grand).toBe(100)
      expect(paid).toBe(75)
      expect(refunded).toBe(0)
      expect(outstanding).toBe(25)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/payments', paymentId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('undo round-trip: order create, line upsert, and order update revert via audit-log undo', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let orderId: string | null = null
    let lineUndoOrderId: string | null = null
    let updateUndoOrderId: string | null = null

    try {
      // (1) Undo of order create removes the order entirely.
      const createResponse = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { currencyCode: 'USD', customerReference: `UNDO-CREATE-${stamp}` , lines: [{ currencyCode: 'USD', quantity: 1, name: 'QA seed line', unitPriceNet: 0, unitPriceGross: 0 }] },
      })
      expect(createResponse.status()).toBe(201)
      orderId = (await readJson(createResponse)).id as string
      const createUndoToken = parseUndoToken(createResponse)
      expect(createUndoToken, 'order create should emit an undo token').toBeTruthy()

      await unwindOrderActionsThroughCreate(request, token, orderId, createUndoToken!)
      const afterCreateUndo = await apiRequest(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, {
        token,
      })
      const afterCreateUndoBody = await readJson(afterCreateUndo)
      expect(
        Array.isArray(afterCreateUndoBody.items) ? afterCreateUndoBody.items.length : 1,
        'order should be gone after create undo',
      ).toBe(0)
      orderId = null // undone; nothing to clean up

      // (2) Undo of a line upsert removes the line and reverts parent totals.
      const lineOrderResponse = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { currencyCode: 'USD' , lines: [{ currencyCode: 'USD', quantity: 1, name: 'QA seed line', unitPriceNet: 0, unitPriceGross: 0 }] },
      })
      expect(lineOrderResponse.status()).toBe(201)
      lineUndoOrderId = (await readJson(lineOrderResponse)).id as string

      const lineResponse = await apiRequest(request, 'POST', '/api/sales/order-lines', {
        token,
        data: {
          orderId: lineUndoOrderId,
          currencyCode: 'USD',
          quantity: 1,
          name: `UNDO line ${stamp}`,
          unitPriceNet: 10,
          unitPriceGross: 10,
        },
      })
      expect(lineResponse.status()).toBe(201)
      const lineUndoToken = parseUndoToken(lineResponse)
      expect(lineUndoToken, 'line upsert should emit an undo token').toBeTruthy()

      const beforeLineUndo = await listChildItems(
        request,
        token,
        'order-lines',
        `orderId=${encodeURIComponent(lineUndoOrderId)}`,
      )
      expect(beforeLineUndo.length).toBe(2) // zero-priced seed line (#4021) + added line

      await runUndo(request, token, lineUndoToken!)
      const afterLineUndo = await listChildItems(
        request,
        token,
        'order-lines',
        `orderId=${encodeURIComponent(lineUndoOrderId)}`,
      )
      expect(afterLineUndo.length, 'added line should be removed after upsert undo (seed line remains)').toBe(1)
      const orderAfterLineUndo = await readSingleDocument(request, token, 'orders', lineUndoOrderId)
      expect(orderAfterLineUndo.lineItemCount).toBe(1) // zero-priced seed line (#4021) remains
      expect(num(orderAfterLineUndo.grandTotalGrossAmount)).toBe(0)

      // (3) Undo of an order update reverts the prior field state. The update-undo
      // restores the document graph snapshot (`comment`/totals/lines/adjustments).
      const updateOrderResponse = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { currencyCode: 'USD' , lines: [{ currencyCode: 'USD', quantity: 1, name: 'QA seed line', unitPriceNet: 0, unitPriceGross: 0 }] },
      })
      expect(updateOrderResponse.status()).toBe(201)
      updateUndoOrderId = (await readJson(updateOrderResponse)).id as string

      const firstUpdate = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token,
        data: { id: updateUndoOrderId, comment: `STATE_A_${stamp}` },
      })
      expect(firstUpdate.status()).toBe(200)

      const secondUpdate = await apiRequest(request, 'PUT', '/api/sales/orders', {
        token,
        data: { id: updateUndoOrderId, comment: `STATE_B_${stamp}` },
      })
      expect(secondUpdate.status()).toBe(200)
      const updateUndoToken = parseUndoToken(secondUpdate)
      expect(updateUndoToken, 'order update should emit an undo token').toBeTruthy()

      const afterSecondUpdate = await readSingleDocument(request, token, 'orders', updateUndoOrderId)
      expect(afterSecondUpdate.comment).toBe(`STATE_B_${stamp}`)

      await runUndo(request, token, updateUndoToken!)
      const afterUpdateUndo = await readSingleDocument(request, token, 'orders', updateUndoOrderId)
      expect(afterUpdateUndo.comment, 'update undo should revert comment to prior state').toBe(`STATE_A_${stamp}`)
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', lineUndoOrderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', updateUndoOrderId)
    }
  })
})
