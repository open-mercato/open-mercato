import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createSalesOrderFixture,
  createSalesQuoteFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import {
  expectOperation,
  redoOk,
  skipIfUndoTestsDisabled,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { readQueryIndexReindexDeclaration } from '@open-mercato/shared/lib/query/migration-reindex'
import * as orderIndexMigration from '../migrations/Migration20261126201000_reindex_sales_orders'

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs', 'query_index', 'entities'] }

const ordersPath = '/api/sales/orders'
const quotesPath = '/api/sales/quotes'
const orderEntityType = 'sales:sales_order'
const readOrderFeatures = ['sales.orders.view']

type SalesScope = ReturnType<typeof getTokenContext>

function orderListPath(filters: Record<string, string>) {
  const query = new URLSearchParams({ sortField: 'createdAt', sortDir: 'desc', ...filters })
  return `${ordersPath}?${query}`
}

async function listOrders(request: APIRequestContext, token: string, filters: Record<string, string>) {
  const response = await apiRequest(request, 'GET', orderListPath(filters), { token })
  expect(response.status(), 'List orders').toBe(200)
  const body = await readJsonSafe<{ items: Array<{ id: string; orderNumber: string }> }>(response)
  expect(Array.isArray(body?.items), 'Order list contains items').toBe(true)
  return body?.items ?? []
}

async function createFixture(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
) {
  const response = await apiRequest(request, 'POST', path, { token, data, retryTransport: false })
  expect(response.status(), `Create fixture via ${path}`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `Created fixture ID from ${path}`)
}

async function createQuote(request: APIRequestContext, token: string, channelId?: string) {
  return createFixture(request, token, quotesPath, {
    channelId,
    currencyCode: 'USD',
    lines: [{
      name: 'Search regression line',
      quantity: 1,
      currencyCode: 'USD',
      unitPriceNet: 10,
      unitPriceGross: 10,
    }],
  })
}

async function convertQuote(request: APIRequestContext, token: string, quoteId: string) {
  const response = await apiRequest(request, 'POST', `${quotesPath}/convert`, {
    token,
    data: { quoteId },
    retryTransport: false,
  })
  expect(response.status(), 'Convert the seeded quote').toBe(200)
  const orderId = expectId((await readJsonSafe<{ orderId?: string }>(response))?.orderId, 'Converted order ID')
  return { orderId, response }
}

function hasNumberSearchTokens({ tenantId, organizationId }: SalesScope, orderId: string) {
  return withClient(async (client) => {
    const result = await client.query(
      `select 1 from search_tokens st
         join search_token_entity_types et on et.id = st.entity_type
         join search_token_fields f on f.id = st.field
        where et.name = $1 and f.name = 'order_number'
          and st.tenant_id = $2 and st.organization_id = $3 and st.entity_id = $4::uuid
        limit 1`,
      [orderEntityType, tenantId, organizationId, orderId],
    )
    return result.rowCount === 1
  })
}

function searchTerms(orderNumber: string) {
  expect(orderNumber.length, 'Order number supports a partial query').toBeGreaterThan(1)
  return [orderNumber, orderNumber.slice(0, -1)]
}

async function expectSearchResult(request: APIRequestContext, token: string, orderId: string, orderNumber: string) {
  for (const search of searchTerms(orderNumber)) {
    await expect.poll(async () => (
      await listOrders(request, token, { search })
    ).filter((order) => order.id === orderId)).toEqual([expect.objectContaining({ id: orderId, orderNumber })])
  }
}

test('TC-SALES-10676: finds converted orders by their full and partial number', async ({ request }) => {
  const token = await getAuthToken(request)
  let directOrderId: string | null = null
  let quoteId: string | null = null
  let convertedOrderId: string | null = null

  try {
    directOrderId = await createSalesOrderFixture(request, token)
    const [directOrder] = await listOrders(request, token, { id: directOrderId })
    await expectSearchResult(request, token, directOrderId, directOrder.orderNumber)

    quoteId = await createSalesQuoteFixture(request, token)
    await createFixture(request, token, '/api/sales/quote-lines', {
      quoteId,
      name: 'Search regression line',
      quantity: 1,
      quantityUnit: 'pc',
      currencyCode: 'USD',
      unitPriceNet: 10,
    })
    const { orderId } = await convertQuote(request, token, quoteId)
    convertedOrderId = orderId
    const [order] = await listOrders(request, token, { id: orderId })
    await expectSearchResult(request, token, orderId, order.orderNumber)
    await expect.poll(() => hasNumberSearchTokens(getTokenContext(token), orderId)).toBe(true)
  } finally {
    await deleteSalesEntityIfExists(request, token, ordersPath, convertedOrderId)
    await deleteSalesEntityIfExists(request, token, quotesPath, quoteId)
    await deleteSalesEntityIfExists(request, token, ordersPath, directOrderId)
  }
})

test('TC-SALES-10676: undo clears the converted order index and redo rebuilds it', async ({ request }) => {
  skipIfUndoTestsDisabled()
  const token = await getAuthToken(request)
  const scope = getTokenContext(token)
  const quoteId = await createQuote(request, token)
  let convertedOrderId: string | null = null

  try {
    const { orderId, response } = await convertQuote(request, token, quoteId)
    convertedOrderId = orderId
    const operation = expectOperation(response, 'quote conversion')
    const [order] = await listOrders(request, token, { id: orderId })
    await expectSearchResult(request, token, orderId, order.orderNumber)
    await expect.poll(() => hasNumberSearchTokens(scope, orderId)).toBe(true)

    await undoOk(request, token, operation.undoToken, 'quote conversion')
    const restoredQuote = await apiRequest(request, 'GET', `${quotesPath}?id=${quoteId}`, { token })
    expect(restoredQuote.status(), 'Read the restored quote').toBe(200)
    expect(await restoredQuote.json()).toMatchObject({ items: [{ id: quoteId, lineItemCount: 1 }] })
    await expect.poll(() => hasNumberSearchTokens(scope, orderId)).toBe(false)
    expect(await listOrders(request, token, { id: orderId })).toEqual([])
    for (const search of searchTerms(order.orderNumber)) {
      expect((await listOrders(request, token, { search })).map((entry) => entry.id)).not.toContain(orderId)
    }

    await redoOk(request, token, operation.logId, 'quote conversion')
    const redoneOrders = await listOrders(request, token, { id: orderId })
    expect(redoneOrders).toHaveLength(1)
    await expectSearchResult(request, token, orderId, redoneOrders[0].orderNumber)
    await expect.poll(() => hasNumberSearchTokens(scope, orderId)).toBe(true)
  } finally {
    await deleteSalesEntityIfExists(request, token, ordersPath, convertedOrderId)
    await deleteSalesEntityIfExists(request, token, quotesPath, quoteId)
  }
})

test('TC-SALES-10676: search and backfill keep encrypted order numbers in scope', async ({ request }) => {
  expect(readQueryIndexReindexDeclaration(orderIndexMigration)).toEqual([orderEntityType])
  const admin = await getAuthToken(request, 'admin')
  const superadmin = await getAuthToken(request, 'superadmin')
  const { tenantId: foreignTenantId } = getTokenContext(admin)
  const stamp = `qa-sales-10676-${randomUUID()}`
  const password = `SalesScope1!${stamp}`
  const cleanup: Array<() => Promise<unknown>> = []

  async function createOrganization(name: string, organizationTenantId: string) {
    const id = await createOrganizationFixture(request, superadmin, { name: `${stamp}-${name}`, tenantId: organizationTenantId })
    cleanup.push(() => deleteOrganizationIfExists(request, superadmin, id))
    return id
  }

  async function createActor(name: string, scope: SalesScope, features: string[]) {
    const roleId = await createRoleFixture(request, superadmin, { name: `${stamp}-${name}`, tenantId: scope.tenantId })
    cleanup.push(() => deleteRoleIfExists(request, superadmin, roleId))
    await setRoleAclFeatures(request, superadmin, { roleId, features, organizations: [scope.organizationId] })
    const email = `${stamp}-${name}@example.test`
    const userId = await createUserFixture(request, superadmin, {
      email, password, organizationId: scope.organizationId, roles: [roleId],
    })
    cleanup.push(() => deleteUserIfExists(request, superadmin, userId))
    const token = await getAuthToken(request, email, password)
    expect(getTokenContext(token)).toEqual(scope)
    return token
  }

  try {
    const tenantId = await createFixture(request, superadmin, '/api/directory/tenants', { name: stamp })
    cleanup.push(() => deleteGeneralEntityIfExists(request, superadmin, '/api/directory/tenants', tenantId))
    const organizationId = await createOrganization('owner', tenantId)
    const scope = { tenantId, organizationId }
    const siblingId = await createOrganization('sibling', tenantId)
    const foreignOrganizationId = await createOrganization('foreign', foreignTenantId)

    const owner = await createActor('owner', scope, [
      ...readOrderFeatures, 'sales.orders.manage', 'sales.quotes.manage', 'sales.channels.manage',
      'entities.definitions.manage', 'query_index.reindex',
    ])
    const sibling = await createActor('sibling', { tenantId, organizationId: siblingId }, readOrderFeatures)
    const foreign = await createActor('foreign', { tenantId: foreignTenantId, organizationId: foreignOrganizationId }, readOrderFeatures)
    const denied = await createActor('denied', scope, [])

    const currentMapRes = await apiRequest(request, 'GET', `/api/entities/encryption?entityId=${encodeURIComponent(orderEntityType)}`, {
      token: owner,
    })
    expect(currentMapRes.status()).toBe(200)
    const currentMap = await readJsonSafe<{ fields?: Array<{ field: string; hashField?: string | null }> }>(currentMapRes)
    const existingFields = Array.isArray(currentMap?.fields) ? currentMap.fields : []
    const mergedOrderFields = existingFields.some((entry) => entry.field === 'order_number')
      ? existingFields
      : [...existingFields, { field: 'order_number' }]

    const map = await apiRequest(request, 'POST', '/api/entities/encryption', {
      token: owner,
      data: { entityId: orderEntityType, fields: mergedOrderFields, isActive: true },
    })
    expect(map.status(), 'Enable order-number encryption in the fixture organization').toBe(200)
    cleanup.push(() => withClient((client) => client.query(
      'delete from encryption_maps where entity_id = $1 and tenant_id = $2 and organization_id = $3',
      [orderEntityType, tenantId, organizationId],
    )))

    const channelId = await createFixture(request, owner, '/api/sales/channels', { name: stamp, code: stamp })
    cleanup.push(() => deleteSalesEntityIfExists(request, owner, '/api/sales/channels', channelId))
    const quoteId = await createQuote(request, owner, channelId)
    cleanup.push(() => deleteSalesEntityIfExists(request, owner, quotesPath, quoteId))
    const { orderId } = await convertQuote(request, owner, quoteId)
    cleanup.push(() => deleteSalesEntityIfExists(request, owner, ordersPath, orderId))

    const [order] = await listOrders(request, owner, { id: orderId })
    const storedNumber = await withClient(async (client) => (await client.query<{ order_number: string }>(
      'select order_number from sales_orders where id = $1 and tenant_id = $2 and organization_id = $3',
      [orderId, tenantId, organizationId],
    )).rows[0]?.order_number)
    expect(isEncryptedPayloadShape(storedNumber), 'Order number is encrypted at rest').toBe(true)
    expect(isEncryptedPayloadShape(order.orderNumber), 'Order detail exposes the decrypted value').toBe(false)
    await expect.poll(() => hasNumberSearchTokens(scope, orderId)).toBe(true)
    await expectSearchResult(request, owner, orderId, order.orderNumber)

    for (const search of searchTerms(order.orderNumber)) {
      for (const actor of [sibling, foreign]) {
        expect((await listOrders(request, actor, { search })).map((entry) => entry.id)).not.toContain(orderId)
      }
      const forbidden = await apiRequest(request, 'GET', orderListPath({ search }), { token: denied })
      expect(forbidden.status(), 'Reject order search without the view feature').toBe(403)
    }

    await withClient((client) => client.query(
      `delete from search_tokens st
         using search_token_entity_types et, search_token_fields f
        where st.entity_type = et.id and st.field = f.id
          and et.name = $1 and st.tenant_id = $2 and st.organization_id = $3
          and st.entity_id = $4::uuid and f.name = 'order_number'`,
      [orderEntityType, tenantId, organizationId, orderId],
    ))
    expect(await hasNumberSearchTokens(scope, orderId)).toBe(false)
    expect((await listOrders(request, owner, { search: order.orderNumber })).map((entry) => entry.id)).not.toContain(orderId)
    const reindex = await apiRequest(request, 'POST', '/api/query_index/reindex', {
      token: owner,
      data: { entityType: orderEntityType, force: false },
    })
    expect(reindex.status(), 'Queue a reindex for the fixture organization').toBe(200)
    await expect.poll(() => hasNumberSearchTokens(scope, orderId)).toBe(true)
    await expectSearchResult(request, owner, orderId, order.orderNumber)
  } finally {
    for (const remove of cleanup.reverse()) {
      try {
        await remove()
      } catch (error) {
        expect.soft(String(error), 'Clean up the scoped search fixture').toBe('')
      }
    }
  }
})
