import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

/**
 * TC-PORTAL-14972 [P1]: Portal session user_agent (and ip_address when present) are encrypted at
 * rest in `customer_user_sessions` and decrypted when read through portal and admin session APIs.
 *
 * Regression for open-mercato/open-mercato#14972: `customer_user_sessions` previously lacked
 * `tenant_id` / `organization_id`, causing the encryption subscriber to resolve a null key id and
 * persist `user_agent` / `ip_address` in clear text despite the active encryption map.
 *
 * Surfaces:
 *   - POST /api/customer_accounts/login
 *   - Direct PostgreSQL inspection of `customer_user_sessions`
 *   - GET /api/customer_accounts/portal/sessions
 *   - GET /api/customer_accounts/admin/users/:id
 */

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'portal', 'entities'] }

type SessionRow = {
  id: string
  tenant_id: string | null
  organization_id: string | null
  ip_address: string | null
  user_agent: string | null
}

function extractCookieValue(
  headers: ReadonlyArray<{ name: string; value: string }>,
  cookieName: string,
): string {
  const escaped = cookieName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`(?:^|[,\\n]\\s*)${escaped}=([^;]+)`)
  for (const header of headers) {
    if (header.name.toLowerCase() !== 'set-cookie') continue
    const match = pattern.exec(header.value)
    if (match) return decodeURIComponent(match[1])
  }
  return ''
}

test.describe('TC-PORTAL-14972: portal session metadata encrypted at rest', () => {
  test('stores user_agent encrypted in customer_user_sessions and decrypts on portal and admin reads', async ({ request }) => {
    expect(process.env.OM_INTEGRATION_TEST, 'Requires the isolated CLI integration runner').toBe('true')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const uniqueMarker = `PortalEnc14972-${randomUUID().slice(0, 8)}`
    const recognizableUserAgent = `Mozilla/5.0 (${uniqueMarker}) TestEngine/14972.0`
    let userId: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {})
      userId = user.id

      const loginResponse = await request.post('/api/customer_accounts/login', {
        data: {
          email: user.email,
          password: user.password,
          tenantId,
        },
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': recognizableUserAgent,
        },
      })
      expect(loginResponse.status(), 'portal login must succeed').toBe(200)

      const responseHeaders = loginResponse.headersArray()
      const authToken = extractCookieValue(responseHeaders, 'customer_auth_token')
      const sessionToken = extractCookieValue(responseHeaders, 'customer_session_token')
      expect(authToken, 'customer_auth_token cookie must be issued').toBeTruthy()
      expect(sessionToken, 'customer_session_token cookie must be issued').toBeTruthy()

      const rows = await withClient(async (client) => {
        const result = await client.query<SessionRow>(
          `select id, tenant_id, organization_id, ip_address, user_agent
           from customer_user_sessions
           where user_id = $1 and deleted_at is null
           order by created_at desc`,
          [user.id],
        )
        return result.rows
      })

      expect(rows, 'portal login must persist a session row').toHaveLength(1)
      const stored = rows[0]
      expect(stored.tenant_id, 'session row must record tenant_id').toBe(tenantId)
      expect(stored.organization_id, 'session row must record organization_id').toBe(organizationId)
      expect(stored.user_agent, 'stored user_agent must be present').toBeTruthy()
      expect(stored.user_agent, 'stored user_agent must not match clear text').not.toBe(recognizableUserAgent)
      expect(stored.user_agent, 'stored user_agent must not contain clear-text marker').not.toContain(uniqueMarker)
      expect(isEncryptedPayloadShape(stored.user_agent), 'stored user_agent must be a v1 AES-GCM envelope').toBe(true)
      if (stored.ip_address !== null) {
        expect(isEncryptedPayloadShape(stored.ip_address), 'non-null ip_address must be a v1 AES-GCM envelope').toBe(true)
      }

      // Portal self-service sessions endpoint must return the decrypted user agent.
      const cookieHeader = `customer_auth_token=${encodeURIComponent(authToken)}; customer_session_token=${encodeURIComponent(sessionToken)}`
      const portalSessionsRes = await request.get('/api/customer_accounts/portal/sessions', {
        headers: portalCookieHeaders({ authToken, sessionToken, cookieHeader }),
      })
      expect(portalSessionsRes.status(), 'portal sessions list must succeed').toBe(200)
      const portalSessionsBody = await readJsonSafe<{
        ok: boolean
        sessions: Array<{ id: string; userAgent: string | null; isCurrent: boolean }>
      }>(portalSessionsRes)
      expect(portalSessionsBody?.ok).toBe(true)
      const portalMatch = portalSessionsBody?.sessions.find((entry) => entry.id === stored.id)
      expect(portalMatch, 'portal session must decrypt user_agent').toMatchObject({
        id: stored.id,
        userAgent: recognizableUserAgent,
        isCurrent: true,
      })

      // Admin user detail endpoint must also return the decrypted user agent.
      const adminDetailRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(adminDetailRes.status(), 'admin user detail must succeed').toBe(200)
      const adminDetailBody = await readJsonSafe<{
        ok: boolean
        sessions: Array<{ id: string; userAgent: string | null }>
      }>(adminDetailRes)
      expect(adminDetailBody?.ok).toBe(true)
      const adminMatch = adminDetailBody?.sessions.find((entry) => entry.id === stored.id)
      expect(adminMatch, 'admin session list must decrypt user_agent').toMatchObject({
        id: stored.id,
        userAgent: recognizableUserAgent,
      })
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })
})
