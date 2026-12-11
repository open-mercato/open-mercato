import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type HistoryBody = { items?: Array<{ source?: string }>; error?: string }

async function createOrderInOrganization(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  stamp: string,
): Promise<string> {
  const created = await apiRequestWithSelectedOrg(request, 'POST', '/api/sales/orders', {
    token,
    selectedOrgId: organizationId,
    data: {
      currencyCode: 'USD',
      lines: [{ currencyCode: 'USD', quantity: 1, name: `QA history scope line ${stamp}`, unitPriceNet: 0, unitPriceGross: 0 }],
    },
  })
  expect(created.status(), 'Order creation in the fixture organization should succeed').toBe(201)
  const body = await readJsonSafe<{ id?: string; orderId?: string }>(created)
  const orderId = expectId(body?.id ?? body?.orderId, 'Order creation should return an id')
  const updated = await apiRequestWithSelectedOrg(request, 'PUT', '/api/sales/orders', {
    token,
    selectedOrgId: organizationId,
    data: { id: orderId, comments: `QA history scope update ${stamp}` },
  })
  expect(updated.ok(), `Order update should succeed: ${updated.status()}`).toBeTruthy()
  return orderId
}

function countActionLogRows(body: HistoryBody | null): number {
  return (body?.items ?? []).filter((item) => item.source === 'action_log').length
}

/**
 * TC-SALES-11618: Document history follows the caller's organization visibility
 *
 * GET /api/sales/document-history must only return history for an order the
 * caller can see. An API key without an organization whose role is visible to
 * organizations A and B must not read the history of an order in organization C,
 * while still reading history for an order in A. A super-admin with C selected
 * keeps full access, and selecting a parent organization keeps access to a
 * document in its child organization.
 */
test.describe('TC-SALES-11618: Document history follows organization visibility', () => {
  test('restricted API key cannot read history of an order outside its visible organizations', async ({ request }) => {
    const operatorToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(operatorToken)
    const stamp = randomUUID()
    const organizationIds: string[] = []
    const orders: Array<{ id: string; organizationId: string }> = []
    let roleId: string | null = null
    let apiKeyId: string | null = null

    try {
      for (const label of ['A', 'B', 'C']) {
        organizationIds.push(await createOrganizationFixture(request, operatorToken, {
          name: `QA SALES-11618 ${label} ${stamp}`,
          tenantId,
        }))
      }
      const [orgA, orgB, orgC] = organizationIds
      const childOfA = await createOrganizationFixture(request, operatorToken, {
        name: `QA SALES-11618 A child ${stamp}`,
        tenantId,
        parentId: orgA,
      })
      organizationIds.push(childOfA)

      const hiddenOrderId = await createOrderInOrganization(request, operatorToken, orgC, stamp)
      orders.push({ id: hiddenOrderId, organizationId: orgC })
      const visibleOrderId = await createOrderInOrganization(request, operatorToken, orgA, stamp)
      orders.push({ id: visibleOrderId, organizationId: orgA })

      const operatorHistory = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(hiddenOrderId)}`,
        { token: operatorToken, selectedOrgId: orgC },
      )
      expect(operatorHistory.status(), 'Super-admin with organization C selected reads its history').toBe(200)
      expect(countActionLogRows(await readJsonSafe<HistoryBody>(operatorHistory))).toBeGreaterThan(0)

      const childOrderId = await createOrderInOrganization(request, operatorToken, childOfA, stamp)
      orders.push({ id: childOrderId, organizationId: childOfA })
      const parentSelectedHistory = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/sales/document-history?kind=order&id=${encodeURIComponent(childOrderId)}`,
        { token: operatorToken, selectedOrgId: orgA },
      )
      expect(parentSelectedHistory.status(), 'Selecting a parent organization keeps access to its child organization documents').toBe(200)
      expect(countActionLogRows(await readJsonSafe<HistoryBody>(parentSelectedHistory))).toBeGreaterThan(0)

      roleId = await createRoleFixture(request, operatorToken, { name: `qa-sales-11618-${stamp}`, tenantId })
      await setRoleAclFeatures(request, operatorToken, {
        roleId,
        features: ['sales.orders.view'],
        organizations: [orgA, orgB],
      })

      const keyResponse = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: operatorToken,
        data: { name: `QA SALES-11618 ${stamp}`, organizationId: null, roles: [roleId] },
      })
      expect(keyResponse.status(), 'API key without an organization should be created').toBe(201)
      const keyBody = await readJsonSafe<{ id?: string; secret?: string; organizationId?: string | null }>(keyResponse)
      apiKeyId = expectId(keyBody?.id, 'API key creation should return an id')
      expect(keyBody?.organizationId ?? null).toBeNull()
      const secret = expectId(keyBody?.secret, 'API key creation should return a secret')

      await withCredentialIsolatedRequest(async (keyRequest) => {
        const headers = { 'x-api-key': secret }

        const ordersList = await keyRequest.get(`/api/sales/orders?id=${encodeURIComponent(hiddenOrderId)}`, { headers })
        expect(ordersList.status()).toBe(200)
        expect((await readJsonSafe<{ items?: unknown[] }>(ordersList))?.items ?? []).toHaveLength(0)

        const hiddenHistory = await keyRequest.get(
          `/api/sales/document-history?kind=order&id=${encodeURIComponent(hiddenOrderId)}`,
          { headers },
        )
        const hiddenBody = await readJsonSafe<HistoryBody>(hiddenHistory)
        expect(countActionLogRows(hiddenBody), 'History of an order outside the visible organizations must not leak').toBe(0)
        expect(hiddenHistory.status()).toBe(404)

        const visibleHistory = await keyRequest.get(
          `/api/sales/document-history?kind=order&id=${encodeURIComponent(visibleOrderId)}`,
          { headers },
        )
        expect(visibleHistory.status(), 'History of an order in a visible organization stays readable').toBe(200)
        expect(countActionLogRows(await readJsonSafe<HistoryBody>(visibleHistory))).toBeGreaterThan(0)
      })
    } finally {
      if (apiKeyId) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(apiKeyId)}`, { token: operatorToken }).catch(() => undefined)
      }
      await deleteRoleIfExists(request, operatorToken, roleId)
      for (const order of orders) {
        await apiRequestWithSelectedOrg(request, 'DELETE', '/api/sales/orders', {
          token: operatorToken,
          selectedOrgId: order.organizationId,
          data: { id: order.id },
        }).catch(() => undefined)
      }
      for (const organizationId of [...organizationIds].reverse()) {
        await deleteOrganizationIfExists(request, operatorToken, organizationId)
      }
    }
  })
})
