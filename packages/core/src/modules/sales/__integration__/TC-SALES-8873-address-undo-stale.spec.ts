import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture } from '@open-mercato/core/helpers/integration/salesFixtures'
import { expectOperation, skipIfUndoTestsDisabled, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['sales', 'audit_logs'] }

const ADDRESSES_PATH = '/api/sales/document-addresses'

async function listOrderAddress(
  request: APIRequestContext,
  token: string,
  orderId: string,
  addressId: string,
): Promise<Record<string, unknown> | null> {
  const res = await apiRequest(
    request,
    'GET',
    `${ADDRESSES_PATH}?page=1&pageSize=50&documentId=${encodeURIComponent(orderId)}&documentKind=order`,
    { token },
  )
  expect(res.status(), 'GET document-addresses should return 200').toBe(200)
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(res)
  return body?.items?.find((item) => item.id === addressId) ?? null
}

/**
 * TC-SALES-8873: undoing a document-address update must refuse when the address was
 * deleted or edited afterwards (#8873, PR-8551 F3).
 */
test.describe('TC-SALES-8873: document address update undo stale guards', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled()
  })

  test('refuses update undo with 409 after the address was deleted', async ({ request }) => {
    const actorAToken = await getAuthToken(request, 'admin')
    const actorBToken = await getAuthToken(request, 'superadmin')
    const { organizationId } = getTokenContext(actorAToken)
    let orderId: string | null = null
    let addressId: string | null = null

    try {
      orderId = await createSalesOrderFixture(request, actorAToken, 'USD')
      const createRes = await apiRequest(request, 'POST', ADDRESSES_PATH, {
        token: actorAToken,
        data: { documentId: orderId, documentKind: 'order', purpose: 'shipping', addressLine1: '1 First St', city: 'Alpha' },
      })
      expect(createRes.status()).toBe(201)
      addressId = (await readJsonSafe<{ id?: string }>(createRes))?.id ?? null
      expect(addressId).toBeTruthy()

      const updateRes = await apiRequest(request, 'PUT', ADDRESSES_PATH, {
        token: actorAToken,
        data: { id: addressId, documentId: orderId, documentKind: 'order', purpose: 'shipping', addressLine1: '2 Second St', city: 'Beta' },
      })
      expect(updateRes.status()).toBe(200)
      const updateOp = expectOperation(updateRes, 'document address update')

      const deleteRes = await apiRequestWithSelectedOrg(request, 'DELETE', ADDRESSES_PATH, {
        token: actorBToken,
        selectedOrgId: organizationId,
        data: { id: addressId, documentId: orderId, documentKind: 'order' },
      })
      expect(deleteRes.status()).toBe(200)
      const deletedId = addressId!
      addressId = null

      const undoRes = await undoByToken(request, actorAToken, updateOp.undoToken)
      expect(undoRes.status(), 'undoing update of a deleted address must return 409').toBe(409)
      expect(await listOrderAddress(request, actorAToken, orderId, deletedId)).toBeNull()
    } finally {
      if (addressId && orderId) {
        await apiRequest(request, 'DELETE', ADDRESSES_PATH, {
          token: actorAToken,
          data: { id: addressId, documentId: orderId, documentKind: 'order' },
        }).catch(() => undefined)
      }
      if (orderId) {
        await apiRequest(request, 'DELETE', '/api/sales/orders', { token: actorAToken, data: { id: orderId } }).catch(() => undefined)
      }
    }
  })

  test('refuses update undo with 409 after a later scalar field edit', async ({ request }) => {
    const actorAToken = await getAuthToken(request, 'admin')
    const actorBToken = await getAuthToken(request, 'superadmin')
    const { organizationId } = getTokenContext(actorAToken)
    let orderId: string | null = null
    let addressId: string | null = null

    try {
      orderId = await createSalesOrderFixture(request, actorAToken, 'USD')
      const createRes = await apiRequest(request, 'POST', ADDRESSES_PATH, {
        token: actorAToken,
        data: { documentId: orderId, documentKind: 'order', purpose: 'shipping', addressLine1: '10 Oak St', city: 'Origin' },
      })
      expect(createRes.status()).toBe(201)
      addressId = (await readJsonSafe<{ id?: string }>(createRes))?.id ?? null
      expect(addressId).toBeTruthy()

      const firstUpdate = await apiRequest(request, 'PUT', ADDRESSES_PATH, {
        token: actorAToken,
        data: { id: addressId, documentId: orderId, documentKind: 'order', purpose: 'shipping', addressLine1: '10 Oak St', city: 'First' },
      })
      expect(firstUpdate.status()).toBe(200)
      const firstOp = expectOperation(firstUpdate, 'first document address update')

      const secondUpdate = await apiRequestWithSelectedOrg(request, 'PUT', ADDRESSES_PATH, {
        token: actorBToken,
        selectedOrgId: organizationId,
        data: { id: addressId, documentId: orderId, documentKind: 'order', purpose: 'shipping', addressLine1: '10 Oak St', city: 'Second' },
      })
      expect(secondUpdate.status()).toBe(200)

      const undoRes = await undoByToken(request, actorAToken, firstOp.undoToken)
      expect(undoRes.status(), 'undoing a stale scalar edit must return 409').toBe(409)
      const current = await listOrderAddress(request, actorAToken, orderId, addressId!)
      expect(current?.city).toBe('Second')
    } finally {
      if (addressId && orderId) {
        await apiRequest(request, 'DELETE', ADDRESSES_PATH, {
          token: actorAToken,
          data: { id: addressId, documentId: orderId, documentKind: 'order' },
        }).catch(() => undefined)
      }
      if (orderId) {
        await apiRequest(request, 'DELETE', '/api/sales/orders', { token: actorAToken, data: { id: orderId } }).catch(() => undefined)
      }
    }
  })
})
