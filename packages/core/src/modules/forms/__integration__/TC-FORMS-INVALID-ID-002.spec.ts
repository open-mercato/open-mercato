import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

test.describe('TC-FORMS-INVALID-ID-002: malformed resume-token submission IDs', () => {
  test('returns not found for malformed submission IDs with a portal session', async ({ request }) => {
    let adminToken: string | null = null
    let customerUserId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId } = getTokenContext(adminToken)
      const customer = await createCustomerUserFixture(request, adminToken)
      customerUserId = customer.id
      const session = await portalLogin(request, { email: customer.email, password: customer.password, tenantId })

      for (const id of ['abc', 'not-a-uuid', 'a'.repeat(300), randomUUID()]) {
        const response = await request.get(`/api/forms/form-submissions/${id}/resume-token`, {
          headers: portalCookieHeaders(session),
        })

        expect(response.status(), id).toBe(404)
        expect(await readJsonSafe(response), id).toEqual({ error: 'NOT_FOUND' })
      }
    } finally {
      await deleteCustomerUserFixture(request, adminToken, customerUserId)
    }
  })

  test('requires a portal session before returning malformed-ID results', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      const response = await anonymous.get('/api/forms/form-submissions/abc/resume-token')

      expect(response.status()).toBe(401)
    })
  })
})
