import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  FAKE_SHOPIFY_CLIENT_ID,
  FAKE_SHOPIFY_CLIENT_SECRET,
  FAKE_SHOPIFY_SHOP_DOMAIN,
} from '../lib/fake-api'

type JsonRecord = Record<string, unknown>

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const TEST_APP_ROOT = process.env.OM_TEST_APP_ROOT?.trim()
const APP_ROOT = TEST_APP_ROOT
  ? path.resolve(TEST_APP_ROOT)
  : path.resolve(process.cwd(), 'apps/mercato')
const APP_QUEUE_BASE_DIR = path.resolve(APP_ROOT, '.mercato/queue')
const INTEGRATION_ID = 'sync_shopify'
const EVENTS_QUEUE = 'events'
const DATA_SYNC_IMPORT_QUEUE = 'data-sync-import'

if (!TEST_APP_ROOT) {
  loadEnv({ path: path.resolve(APP_ROOT, '.env') })
  process.env.QUEUE_BASE_DIR = APP_QUEUE_BASE_DIR
}

async function readJson(response: APIResponse): Promise<JsonRecord> {
  return ((await readJsonSafe<JsonRecord>(response)) ?? {}) as JsonRecord
}

function decodeTokenScope(token: string): { tenantId: string; orgId: string } {
  const [, payload] = token.split('.')
  if (!payload) throw new Error('Auth token is missing a JWT payload')
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as JsonRecord
  const tenantId = typeof claims.tenantId === 'string' ? claims.tenantId : ''
  const orgId = typeof claims.orgId === 'string' ? claims.orgId : ''
  if (!tenantId || !orgId) throw new Error('Auth token is missing tenantId/orgId claims')
  return { tenantId, orgId }
}

function scopedHeaders(token: string): Record<string, string> {
  const scope = decodeTokenScope(token)
  return {
    Authorization: `Bearer ${token}`,
    Cookie: `om_selected_tenant=${scope.tenantId}; om_selected_org=${scope.orgId}`,
  }
}

async function waitForCompletedRun(
  request: APIRequestContext,
  token: string,
  runId: string,
): Promise<JsonRecord> {
  const deadline = Date.now() + 180_000
  let lastRunBody: JsonRecord = {}
  while (Date.now() < deadline) {
    const runResponse = await apiRequest(request, 'GET', `/api/data_sync/runs/${encodeURIComponent(runId)}`, { token })
    expect(runResponse.status()).toBe(200)
    lastRunBody = await readJson(runResponse)
    const status = String(lastRunBody.status ?? '')
    if (status === 'completed') {
      await drainIntegrationQueue(EVENTS_QUEUE, { appRoot: APP_ROOT }).catch(() => 0)
      return lastRunBody
    }
    if (status === 'failed' || status === 'cancelled') {
      throw new Error(`Sync run ${runId} finished with ${status}: ${JSON.stringify(lastRunBody)}`)
    }
    if (process.env.AUTO_SPAWN_WORKERS !== 'true') {
      await drainIntegrationQueue(DATA_SYNC_IMPORT_QUEUE, { appRoot: APP_ROOT })
    }
    await new Promise((resolve) => setTimeout(resolve, 750))
  }
  throw new Error(`Timed out waiting for sync run ${runId}. Last response: ${JSON.stringify(lastRunBody)}`)
}

async function startImport(
  request: APIRequestContext,
  token: string,
  entityType: string,
): Promise<string> {
  const response = await request.fetch(`${BASE_URL}/api/data_sync/run`, {
    method: 'POST',
    headers: {
      ...scopedHeaders(token),
      'Content-Type': 'application/json',
    },
    data: {
      integrationId: INTEGRATION_ID,
      entityType,
      direction: 'import',
      fullSync: true,
      batchSize: 25,
    },
  })
  const body = await readJson(response)
  expect(response.status(), JSON.stringify(body)).toBe(201)
  const runId = String(body.id ?? body.runId ?? '')
  expect(runId).toMatch(/^[0-9a-f-]{36}$/i)
  return runId
}

let sharedDbClient: Client | null = null

async function getDbClient(): Promise<Client> {
  if (sharedDbClient) return sharedDbClient
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('DATABASE_URL is required for TC-SS-001 mapping lookups')
  const client = new Client({ connectionString })
  await client.connect()
  sharedDbClient = client
  return client
}

async function closeDbClient(): Promise<void> {
  const client = sharedDbClient
  sharedDbClient = null
  if (client) await client.end()
}

async function findMappedLocalId(
  entityType: string,
  externalId: string,
  scope: { tenantId: string; orgId: string },
): Promise<string | null> {
  const client = await getDbClient()
  const result = await client.query<{ internal_entity_id: string }>(
    `
      select internal_entity_id
      from sync_external_id_mappings
      where integration_id = $1
        and internal_entity_type = $2
        and external_id = $3
        and organization_id = $4
        and tenant_id = $5
        and deleted_at is null
      order by updated_at desc
      limit 1
    `,
    [INTEGRATION_ID, entityType, externalId, scope.orgId, scope.tenantId],
  )
  return result.rows[0]?.internal_entity_id ?? null
}

async function seedInterruptedOrder(
  request: APIRequestContext,
  token: string,
  externalId: string,
  interruption: 'before-payment' | 'after-payment',
  createdOrderIds: string[],
) {
  const scope = decodeTokenScope(token)
  const currencyCode = 'EUR'
  const operationKey = `sync_shopify:initial:${externalId}`
  const snapshot = {
    id: externalId,
    name: `#QA-${interruption}`,
    createdAt: '2026-10-01T00:00:00.000Z',
    displayFinancialStatus: 'PARTIALLY_REFUNDED',
    received: { currencyCode, currencyDecimalPlaces: 2, amount: '94.75' },
    refunded: { currencyCode, currencyDecimalPlaces: 2, amount: '13.25' },
  }
  const created = await apiRequest(request, 'POST', '/api/sales/orders', {
    token,
    data: {
      currencyCode,
      externalReference: snapshot.name,
      metadata: { shopifyOrderId: externalId, shopifyInitialPayment: snapshot },
      lines: [{ currencyCode, quantity: 1, name: snapshot.name, unitPriceNet: 100, unitPriceGross: 100 }],
    },
  })
  expect(created.status()).toBe(201)
  const orderId = expectId((await readJson(created)).id, 'interrupted order')
  createdOrderIds.push(orderId)
  const client = await getDbClient()
  await client.query(
    `insert into sync_external_id_mappings
       (integration_id, internal_entity_type, internal_entity_id, external_id, organization_id, tenant_id, sync_status, created_at, updated_at)
       values ($1, 'sales_order', $2, $3, $4, $5, 'synced', now(), now())`,
    [INTEGRATION_ID, orderId, externalId, scope.orgId, scope.tenantId],
  )
  let paymentId: string | null = null
  if (interruption === 'after-payment') {
    const paid = await apiRequest(request, 'POST', '/api/sales/payments', {
      token,
      data: {
        orderId, operationKey, currencyCode, amount: snapshot.received.amount,
        capturedAmount: snapshot.received.amount, refundedAmount: snapshot.refunded.amount,
      },
    })
    expect(paid.status()).toBe(201)
    paymentId = expectId((await readJson(paid)).id, 'committed payment before acknowledgement')
  }

  return async () => {
    expect(await findMappedLocalId('sales_order', externalId, scope)).toBe(orderId)
    const result = await client.query(
      `select payment.id, payment.operation_key, payment.currency_code,
              trim_scale(payment.captured_amount)::text as captured, trim_scale(payment.refunded_amount)::text as refunded,
              ledger.payment_id
       from sales_payments payment
       left join sales_payment_operation_keys ledger
         on ledger.tenant_id = payment.tenant_id and ledger.organization_id = payment.organization_id
         and ledger.order_id = payment.order_id and ledger.operation_key = payment.operation_key
       where payment.order_id = $1 and payment.tenant_id = $2 and payment.organization_id = $3 and payment.deleted_at is null`,
      [orderId, scope.tenantId, scope.orgId],
    )
    expect(result.rows).toHaveLength(1)
    paymentId ??= expectId(result.rows[0].id, 'recovered payment')
    expect(result.rows[0]).toEqual({
      id: paymentId, operation_key: operationKey, currency_code: currencyCode,
      captured: snapshot.received.amount, refunded: snapshot.refunded.amount, payment_id: paymentId,
    })
  }
}

async function softDeleteScopedMappings(scope: { tenantId: string; orgId: string }): Promise<void> {
  const client = await getDbClient()
  await client.query(
    `
      update sync_external_id_mappings
      set deleted_at = now(), updated_at = now()
      where integration_id = $1
        and organization_id = $2
        and tenant_id = $3
        and deleted_at is null
    `,
    [INTEGRATION_ID, scope.orgId, scope.tenantId],
  )
}

async function fetchListItem(
  request: APIRequestContext,
  token: string,
  collectionPath: string,
  id: string,
): Promise<JsonRecord | null> {
  const response = await apiRequest(
    request,
    'GET',
    `${collectionPath}?id=${encodeURIComponent(id)}&pageSize=1`,
    { token },
  )
  expect(response.status(), `GET ${collectionPath}?id= should be 200`).toBe(200)
  const body = await readJson(response)
  const items = Array.isArray(body.items) ? body.items as JsonRecord[] : []
  return items[0] ?? null
}

test.describe('TC-SS-001: Shopify import via fake Admin API', () => {
  test('credentials, health, import, idempotency, and tenant scoping', async ({ request }) => {
    test.setTimeout(300_000)
    const token = await getAuthToken(request, 'admin')
    const previousCredentialsResponse = await apiRequest(
      request,
      'GET',
      `/api/integrations/${INTEGRATION_ID}/credentials`,
      { token },
    )
    expect(previousCredentialsResponse.status()).toBe(200)
    const previousCredentialsBody = await readJson(previousCredentialsResponse)
    const previousCredentials =
      previousCredentialsBody.credentials && typeof previousCredentialsBody.credentials === 'object'
        ? previousCredentialsBody.credentials as JsonRecord
        : {}

    const detailBefore = await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}`, { token })
    expect(detailBefore.status()).toBe(200)
    const detailBeforeBody = await readJson(detailBefore)
    const baselineState = detailBeforeBody.state && typeof detailBeforeBody.state === 'object'
      ? detailBeforeBody.state as JsonRecord
      : {}

    const scope = decodeTokenScope(token)
    const createdProductIds: string[] = []
    const createdPersonIds: string[] = []
    const createdOrderIds: string[] = []
    const runIds: string[] = []

    try {
      // Prior runs may leave mappings that point at soft-deleted rows; clear them
      // so this import creates fresh entities instead of updating ghosts.
      const staleProductId = await findMappedLocalId('catalog_product', 'gid://shopify/Product/9001', scope)
      const stalePersonId = await findMappedLocalId('customer_person', 'gid://shopify/Customer/9001', scope)
      const staleOrderIds = [
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9001', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9002', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9003', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9004', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9005', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9006', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9007', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9008', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9009', scope),
        await findMappedLocalId('sales_order', 'gid://shopify/Order/9010', scope),
      ]
      for (const orderId of staleOrderIds) {
        if (orderId) await deleteEntityIfExists(request, token, '/api/sales/orders', orderId)
      }
      if (stalePersonId) await deleteEntityIfExists(request, token, '/api/customers/people', stalePersonId)
      if (staleProductId) await deleteEntityIfExists(request, token, '/api/catalog/products', staleProductId)
      await softDeleteScopedMappings(scope)

      const saveCredentials = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: {
          credentials: {
            shopDomain: FAKE_SHOPIFY_SHOP_DOMAIN,
            clientId: FAKE_SHOPIFY_CLIENT_ID,
            clientSecret: FAKE_SHOPIFY_CLIENT_SECRET,
            apiVersion: '2026-07',
          },
        },
      })
      expect(saveCredentials.status()).toBe(200)

      const enable = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/state`, {
        token,
        data: { isEnabled: true, reauthRequired: false },
      })
      expect(enable.status()).toBe(200)

      const health = await apiRequest(request, 'POST', `/api/integrations/${INTEGRATION_ID}/health`, { token })
      expect(health.status()).toBe(200)
      const healthBody = await readJson(health)
      expect(healthBody.status === 'healthy' || healthBody.lastHealthStatus === 'healthy' || String(healthBody.message ?? '').includes('QA Shopify')).toBe(true)

      const uiPage = await request.get(`${BASE_URL}/backend/integrations/${INTEGRATION_ID}`, {
        headers: scopedHeaders(token),
      })
      expect(uiPage.status()).toBeLessThan(500)

      const verifyRecovered = await seedInterruptedOrder(
        request, token, 'gid://shopify/Order/9009', 'before-payment', createdOrderIds,
      )
      const verifyAcknowledged = await seedInterruptedOrder(
        request, token, 'gid://shopify/Order/9010', 'after-payment', createdOrderIds,
      )
      for (const entityType of ['products', 'customers', 'orders'] as const) {
        const runId = await startImport(request, token, entityType)
        runIds.push(runId)
        const summary = await waitForCompletedRun(request, token, runId)
        expect(Number(summary.failedCount ?? 0)).toBe(0)
        expect(Number(summary.createdCount ?? 0) + Number(summary.updatedCount ?? 0) + Number(summary.skippedCount ?? 0)).toBeGreaterThan(0)
      }

      await verifyRecovered()
      await verifyAcknowledged()
      const productId = await findMappedLocalId('catalog_product', 'gid://shopify/Product/9001', scope)
      expect(productId).toMatch(/^[0-9a-f-]{36}$/i)
      createdProductIds.push(productId!)

      const productDetailBody = await fetchListItem(request, token, '/api/catalog/products', productId!)
      expect(productDetailBody).not.toBeNull()
      expect(String(productDetailBody?.title ?? '')).toContain('QA Shopify Import Product')

      const variantListResponse = await apiRequest(
        request,
        'GET',
        `/api/catalog/variants?productId=${encodeURIComponent(productId!)}&pageSize=100`,
        { token },
      )
      expect(variantListResponse.status()).toBe(200)
      const variantListBody = await readJson(variantListResponse)
      const variantItems = Array.isArray(variantListBody.items) ? variantListBody.items as JsonRecord[] : []
      expect(variantItems.length).toBeGreaterThanOrEqual(100)

      const personId = await findMappedLocalId('customer_person', 'gid://shopify/Customer/9001', scope)
      expect(personId).toMatch(/^[0-9a-f-]{36}$/i)
      createdPersonIds.push(personId!)
      const personDetail = await apiRequest(
        request,
        'GET',
        `/api/customers/people/${encodeURIComponent(personId!)}`,
        { token },
      )
      expect(personDetail.status()).toBe(200)
      const personBody = await readJson(personDetail)
      const personEmail = String(
        personBody.primaryEmail
          ?? (personBody.person as JsonRecord | undefined)?.primaryEmail
          ?? '',
      )
      expect(personEmail).toBe('ada.qa.sync-shopify@example.com')

      const orderId = await findMappedLocalId('sales_order', 'gid://shopify/Order/9001', scope)
      expect(orderId).toMatch(/^[0-9a-f-]{36}$/i)
      createdOrderIds.push(orderId!)

      const order = await fetchListItem(request, token, '/api/sales/orders', orderId!)
      expect(order).not.toBeNull()
      const lineCount = Number(
        order?.lineItemCount
          ?? (Array.isArray(order?.lines) ? (order.lines as unknown[]).length : 0),
      )
      expect(lineCount).toBeGreaterThanOrEqual(50)
      expect(Number(order?.grandTotalGrossAmount ?? 0)).toBeGreaterThan(0)

      const discountedOrderId = await findMappedLocalId('sales_order', 'gid://shopify/Order/9002', scope)
      expect(discountedOrderId).toMatch(/^[0-9a-f-]{36}$/i)
      createdOrderIds.push(discountedOrderId!)
      const discountedOrder = await fetchListItem(request, token, '/api/sales/orders', discountedOrderId!)
      expect(discountedOrder).not.toBeNull()
      expect(Number(discountedOrder?.grandTotalGrossAmount ?? 0)).toBeCloseTo(88, 1)
      expect(Number(discountedOrder?.discountTotalAmount ?? 0)).toBeGreaterThan(0)
      expect(Number(discountedOrder?.shippingGrossAmount ?? discountedOrder?.shippingNetAmount ?? 0)).toBeCloseTo(8, 1)
      // PAID Shopify orders should not show the full total as outstanding (#7399).
      expect(Number(discountedOrder?.outstandingAmount ?? discountedOrder?.grandTotalGrossAmount ?? 0)).toBeCloseTo(0, 1)

      const taxInclusiveOrderId = await findMappedLocalId('sales_order', 'gid://shopify/Order/9003', scope)
      expect(taxInclusiveOrderId).toMatch(/^[0-9a-f-]{36}$/i)
      createdOrderIds.push(taxInclusiveOrderId!)
      const taxInclusiveOrder = await fetchListItem(request, token, '/api/sales/orders', taxInclusiveOrderId!)
      expect(taxInclusiveOrder).not.toBeNull()
      expect(Number(taxInclusiveOrder?.grandTotalGrossAmount ?? 0)).toBeCloseTo(123, 1)
      expect(Number(taxInclusiveOrder?.taxTotalAmount ?? 0)).toBeCloseTo(23, 1)
      expect(Number(taxInclusiveOrder?.grandTotalNetAmount ?? taxInclusiveOrder?.subtotalNetAmount ?? 0)).toBeCloseTo(100, 1)

      const taxedShippingOrderId = await findMappedLocalId('sales_order', 'gid://shopify/Order/9004', scope)
      expect(taxedShippingOrderId).toMatch(/^[0-9a-f-]{36}$/i)
      createdOrderIds.push(taxedShippingOrderId!)
      const taxedShippingOrder = await fetchListItem(request, token, '/api/sales/orders', taxedShippingOrderId!)
      expect(taxedShippingOrder).not.toBeNull()
      expect(Number(taxedShippingOrder?.grandTotalGrossAmount ?? 0)).toBeCloseTo(118.8, 1)
      expect(Number(taxedShippingOrder?.taxTotalAmount ?? 0)).toBeCloseTo(8.8, 1)

      for (const fixture of [
        { id: '9005', net: 90, tax: 20.7, gross: 110.7, outstanding: 0 },
        { id: '9006', net: 100, tax: 23, gross: 123, outstanding: 83 },
        { id: '9007', net: 50, tax: 11.5, gross: 61.5, outstanding: 0 },
        { id: '9008', net: 0, tax: 0, gross: 0, outstanding: 0 },
      ]) {
        const financialOrderId = await findMappedLocalId('sales_order', `gid://shopify/Order/${fixture.id}`, scope)
        expect(financialOrderId).toMatch(/^[0-9a-f-]{36}$/i)
        createdOrderIds.push(financialOrderId!)
        const financialOrder = await fetchListItem(request, token, '/api/sales/orders', financialOrderId!)
        expect(financialOrder).not.toBeNull()
        expect(Number(financialOrder?.grandTotalNetAmount ?? financialOrder?.subtotalNetAmount)).toBeCloseTo(fixture.net, 2)
        expect(Number(financialOrder?.taxTotalAmount)).toBeCloseTo(fixture.tax, 2)
        expect(Number(financialOrder?.grandTotalGrossAmount)).toBeCloseTo(fixture.gross, 2)
        expect(Number(financialOrder?.outstandingAmount)).toBeCloseTo(fixture.outstanding, 2)
      }

      // Delete person + one order, then re-import — must recreate instead of fail/skip (#7397).
      await deleteEntityIfExists(request, token, '/api/sales/orders', discountedOrderId!)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId!)
      const recreateCustomersRunId = await startImport(request, token, 'customers')
      runIds.push(recreateCustomersRunId)
      const recreateCustomersSummary = await waitForCompletedRun(request, token, recreateCustomersRunId)
      expect(Number(recreateCustomersSummary.failedCount ?? 0)).toBe(0)
      expect(Number(recreateCustomersSummary.createdCount ?? 0)).toBeGreaterThanOrEqual(1)
      const recreatedPersonId = await findMappedLocalId('customer_person', 'gid://shopify/Customer/9001', scope)
      expect(recreatedPersonId).toMatch(/^[0-9a-f-]{36}$/i)
      expect(recreatedPersonId).not.toBe(personId)
      createdPersonIds.push(recreatedPersonId!)

      const recreateOrdersRunId = await startImport(request, token, 'orders')
      runIds.push(recreateOrdersRunId)
      const recreateOrdersSummary = await waitForCompletedRun(request, token, recreateOrdersRunId)
      expect(Number(recreateOrdersSummary.failedCount ?? 0)).toBe(0)
      expect(Number(recreateOrdersSummary.createdCount ?? 0)).toBeGreaterThanOrEqual(1)
      await verifyRecovered()
      await verifyAcknowledged()
      const recreatedDiscountedId = await findMappedLocalId('sales_order', 'gid://shopify/Order/9002', scope)
      expect(recreatedDiscountedId).toMatch(/^[0-9a-f-]{36}$/i)
      expect(recreatedDiscountedId).not.toBe(discountedOrderId)
      createdOrderIds.push(recreatedDiscountedId!)

      // Re-run should backfill customer on surviving orders that were imported without one (#7398),
      // and skip intact mappings.
      const secondOrdersRunId = await startImport(request, token, 'orders')
      runIds.push(secondOrdersRunId)
      const secondSummary = await waitForCompletedRun(request, token, secondOrdersRunId)
      expect(Number(secondSummary.createdCount ?? 0)).toBe(0)
      expect(
        Number(secondSummary.skippedCount ?? 0) + Number(secondSummary.updatedCount ?? 0),
      ).toBeGreaterThanOrEqual(4)
      expect(Number(secondSummary.failedCount ?? 0)).toBe(0)

      await verifyRecovered()
      await verifyAcknowledged()
      const refundedId = await findMappedLocalId('sales_order', 'gid://shopify/Order/9007', scope)
      const client = await getDbClient()
      const payments = await client.query(
        `select operation_key, captured_amount, refunded_amount
         from sales_payments where order_id = $1 and tenant_id = $2 and organization_id = $3 and deleted_at is null`,
        [refundedId, scope.tenantId, scope.orgId],
      )
      expect(payments.rows).toHaveLength(1)
      expect(payments.rows[0].operation_key).toContain('gid://shopify/Order/9007')
      expect(Number(payments.rows[0].captured_amount)).toBeCloseTo(123, 2)
      expect(Number(payments.rows[0].refunded_amount)).toBeCloseTo(61.5, 2)

      const linkedOrder = await fetchListItem(request, token, '/api/sales/orders', orderId!)
      expect(String(linkedOrder?.customerEntityId ?? '')).toBe(recreatedPersonId!)

      const employeeToken = await getAuthToken(request, 'employee')
      const employeeProducts = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?id=${encodeURIComponent(productId!)}&pageSize=1`,
        { token: employeeToken },
      )
      expect([200, 403, 404]).toContain(employeeProducts.status())
      if (employeeProducts.status() === 200) {
        const employeeBody = await readJson(employeeProducts)
        const employeeItems = Array.isArray(employeeBody.items) ? employeeBody.items as JsonRecord[] : []
        const employeeItem = employeeItems[0] ?? {}
        const employeeOrg = String(employeeItem.organizationId ?? '')
        expect(employeeOrg === '' || employeeOrg === scope.orgId).toBe(true)
      }
    } finally {
      for (const runId of runIds) {
        await apiRequest(request, 'POST', `/api/data_sync/runs/${encodeURIComponent(runId)}/cancel`, { token }).catch(() => undefined)
      }
      for (const orderId of createdOrderIds) {
        await deleteEntityIfExists(request, token, '/api/sales/orders', orderId)
      }
      for (const personId of createdPersonIds) {
        await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      }
      for (const productId of createdProductIds) {
        await deleteEntityIfExists(request, token, '/api/catalog/products', productId)
      }
      await softDeleteScopedMappings(scope).catch(() => undefined)
      await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: { credentials: previousCredentials },
      }).catch(() => undefined)
      await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/state`, {
        token,
        data: {
          isEnabled: typeof baselineState.isEnabled === 'boolean' ? baselineState.isEnabled : true,
          reauthRequired: typeof baselineState.reauthRequired === 'boolean' ? baselineState.reauthRequired : false,
        },
      }).catch(() => undefined)
      await closeDbClient()
    }
  })

  test('masks legacy accessToken in credentials API and preserves save/permission boundaries (#8892)', async ({ request }) => {
    const MASKED_SECRET_VALUE = '__om_secret_unchanged__'
    const legacyToken = 'shpat_synthetic_legacy_8892_token'
    const replacementToken = 'shpat_synthetic_replacement_8892_token'
    const token = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')

    const previousCredentialsResponse = await apiRequest(
      request,
      'GET',
      `/api/integrations/${INTEGRATION_ID}/credentials`,
      { token },
    )
    expect(previousCredentialsResponse.status()).toBe(200)
    const previousCredentialsBody = await readJson(previousCredentialsResponse)
    const previousCredentials =
      previousCredentialsBody.credentials && typeof previousCredentialsBody.credentials === 'object'
        ? previousCredentialsBody.credentials as JsonRecord
        : {}

    const detailBefore = await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}`, { token })
    expect(detailBefore.status()).toBe(200)
    const detailBeforeBody = await readJson(detailBefore)
    const baselineState = detailBeforeBody.state && typeof detailBeforeBody.state === 'object'
      ? detailBeforeBody.state as JsonRecord
      : {}

    try {
      // 1. Legacy accessToken stored alone is masked on GET and works for health checks.
      const saveLegacy = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: {
          credentials: {
            shopDomain: FAKE_SHOPIFY_SHOP_DOMAIN,
            accessToken: legacyToken,
            apiVersion: '2026-07',
          },
        },
      })
      expect(saveLegacy.status()).toBe(200)

      const readLegacyResponse = await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}/credentials`, { token })
      expect(readLegacyResponse.status()).toBe(200)
      const readLegacyText = await readLegacyResponse.text()
      expect(readLegacyText).not.toContain(legacyToken)
      const readLegacyBody = JSON.parse(readLegacyText) as JsonRecord
      expect((readLegacyBody.credentials as JsonRecord)?.accessToken).toBe(MASKED_SECRET_VALUE)
      expect((readLegacyBody.secretFieldsConfigured as JsonRecord)?.accessToken).toBe(true)

      const enable = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/state`, {
        token,
        data: { isEnabled: true, reauthRequired: false },
      })
      expect(enable.status()).toBe(200)

      const legacyHealth = await apiRequest(request, 'POST', `/api/integrations/${INTEGRATION_ID}/health`, { token })
      expect(legacyHealth.status()).toBe(200)
      const legacyHealthBody = await readJson(legacyHealth)
      expect(
        legacyHealthBody.status === 'healthy'
          || legacyHealthBody.lastHealthStatus === 'healthy'
          || String(legacyHealthBody.message ?? '').includes('QA Shopify'),
      ).toBe(true)

      // 2. Permission boundary: employee without integrations.credentials.manage is denied.
      const employeeRead = await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}/credentials`, { token: employeeToken })
      expect(employeeRead.status()).toBe(403)
      expect(await employeeRead.text()).not.toContain(legacyToken)

      // 3. Unchanged save via unchangedSecretFields preserves the stored token.
      const saveUnchangedList = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: {
          credentials: {
            shopDomain: FAKE_SHOPIFY_SHOP_DOMAIN,
            apiVersion: '2026-07',
          },
          unchangedSecretFields: ['accessToken'],
        },
      })
      expect(saveUnchangedList.status()).toBe(200)
      const readAfterList = await readJson(await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}/credentials`, { token }))
      expect((readAfterList.credentials as JsonRecord)?.accessToken).toBe(MASKED_SECRET_VALUE)
      expect((readAfterList.secretFieldsConfigured as JsonRecord)?.accessToken).toBe(true)

      // 4. Unchanged save via sentinel round-trip preserves the stored token.
      const saveSentinel = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: {
          credentials: {
            shopDomain: FAKE_SHOPIFY_SHOP_DOMAIN,
            accessToken: MASKED_SECRET_VALUE,
            apiVersion: '2026-07',
          },
        },
      })
      expect(saveSentinel.status()).toBe(200)
      const readAfterSentinel = await readJson(await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}/credentials`, { token }))
      expect((readAfterSentinel.credentials as JsonRecord)?.accessToken).toBe(MASKED_SECRET_VALUE)
      expect((readAfterSentinel.secretFieldsConfigured as JsonRecord)?.accessToken).toBe(true)

      // 5. Coexisting client credentials and legacy accessToken are both masked.
      const saveCoexisting = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: {
          credentials: {
            shopDomain: FAKE_SHOPIFY_SHOP_DOMAIN,
            clientId: FAKE_SHOPIFY_CLIENT_ID,
            clientSecret: FAKE_SHOPIFY_CLIENT_SECRET,
            accessToken: legacyToken,
            apiVersion: '2026-07',
          },
        },
      })
      expect(saveCoexisting.status()).toBe(200)
      const readCoexistingResponse = await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}/credentials`, { token })
      expect(readCoexistingResponse.status()).toBe(200)
      const readCoexistingText = await readCoexistingResponse.text()
      expect(readCoexistingText).not.toContain(legacyToken)
      expect(readCoexistingText).not.toContain(FAKE_SHOPIFY_CLIENT_SECRET)
      const readCoexistingBody = JSON.parse(readCoexistingText) as JsonRecord
      expect((readCoexistingBody.credentials as JsonRecord)?.clientSecret).toBe(MASKED_SECRET_VALUE)
      expect((readCoexistingBody.credentials as JsonRecord)?.accessToken).toBe(MASKED_SECRET_VALUE)
      expect((readCoexistingBody.secretFieldsConfigured as JsonRecord)?.clientSecret).toBe(true)
      expect((readCoexistingBody.secretFieldsConfigured as JsonRecord)?.accessToken).toBe(true)

      // 6. Replacement save updates and masks the new token.
      const saveReplacement = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: {
          credentials: {
            shopDomain: FAKE_SHOPIFY_SHOP_DOMAIN,
            accessToken: replacementToken,
            apiVersion: '2026-07',
          },
        },
      })
      expect(saveReplacement.status()).toBe(200)
      const readReplacementText = await (await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}/credentials`, { token })).text()
      expect(readReplacementText).not.toContain(legacyToken)
      expect(readReplacementText).not.toContain(replacementToken)
      const readReplacementBody = JSON.parse(readReplacementText) as JsonRecord
      expect((readReplacementBody.credentials as JsonRecord)?.accessToken).toBe(MASKED_SECRET_VALUE)
      expect((readReplacementBody.secretFieldsConfigured as JsonRecord)?.accessToken).toBe(true)

      // 7. Clearing save omits accessToken from stored credentials.
      const saveClear = await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: {
          credentials: {
            shopDomain: FAKE_SHOPIFY_SHOP_DOMAIN,
            apiVersion: '2026-07',
          },
        },
      })
      expect(saveClear.status()).toBe(200)
      const readClearedBody = await readJson(await apiRequest(request, 'GET', `/api/integrations/${INTEGRATION_ID}/credentials`, { token }))
      expect((readClearedBody.credentials as JsonRecord)?.accessToken).toBeUndefined()
      expect((readClearedBody.secretFieldsConfigured as JsonRecord)?.accessToken).toBe(false)
    } finally {
      await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/credentials`, {
        token,
        data: { credentials: previousCredentials },
      }).catch(() => undefined)
      await apiRequest(request, 'PUT', `/api/integrations/${INTEGRATION_ID}/state`, {
        token,
        data: {
          isEnabled: typeof baselineState.isEnabled === 'boolean' ? baselineState.isEnabled : true,
          reauthRequired: typeof baselineState.reauthRequired === 'boolean' ? baselineState.reauthRequired : false,
        },
      }).catch(() => undefined)
    }
  })
})
