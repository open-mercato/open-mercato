import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { portalCookieHeaders, portalLogin } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'customer_accounts'],
}

/**
 * TC-PRIVACY-12644-portal-oversized-body (PR #12644).
 *
 * POST /api/privacy/portal/requests reads its (strictly empty) JSON body with a
 * 1024-byte cap. An authenticated portal customer sending a larger body gets 413
 * `payload_too_large` — whether the size is announced in Content-Length or only
 * discovered while streaming a chunked body — and no removal request is recorded.
 * The control: an empty `{}` body from the same customer is accepted (201).
 *
 * Self-contained: organization, portal role, portal user and any created
 * privacy request are removed in `finally`.
 */

const PORTAL_REQUESTS_PATH = '/api/privacy/portal/requests'
const BODY_LIMIT_BYTES = 1024

type PortalReceipt = { receipt?: string }

test.describe('TC-PRIVACY-12644: portal removal intake rejects oversized bodies', () => {
  test('oversized JSON body returns 413 payload_too_large and records nothing', async ({ request }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL
    if (!baseURL) throw new Error('[internal] Playwright baseURL is required')
    const origin = new URL(baseURL).origin
    const staffToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const email = `privacy.oversize.${suffix}@example.com`
    const password = `Aa1!${suffix}`
    let organizationId: string | null = null
    let roleId: string | null = null
    let customerUserId: string | null = null
    const receipts: string[] = []

    const staffRequest = (method: string, path: string, data?: unknown) =>
      apiRequest(request, method, path, {
        token: staffToken,
        headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
        data,
      })

    try {
      organizationId = await createOrganizationFixture(request, staffToken, {
        name: `QA Privacy Oversize ${suffix}`,
        tenantId,
      })

      const roleRes = await staffRequest('POST', '/api/customer_accounts/admin/roles', {
        name: `QA Privacy Oversize ${suffix}`,
        slug: `qa-privacy-oversize-${suffix}`,
      })
      expect(roleRes.status()).toBe(201)
      roleId = (await readJsonSafe<{ role?: { id?: string } }>(roleRes))?.role?.id ?? null
      if (!roleId) throw new Error('[internal] Portal role fixture has no ID')
      const aclRes = await staffRequest('PUT', `/api/customer_accounts/admin/roles/${roleId}/acl`, {
        features: ['portal.privacy_requests.submit'],
      })
      expect(aclRes.ok()).toBeTruthy()

      const userRes = await staffRequest('POST', '/api/customer_accounts/admin/users', {
        email,
        password,
        displayName: `Privacy Oversize ${suffix}`,
        roleIds: [roleId],
      })
      expect(userRes.status()).toBe(201)
      customerUserId = (await readJsonSafe<{ user?: { id?: string } }>(userRes))?.user?.id ?? null
      if (!customerUserId) throw new Error('[internal] Portal user fixture has no ID')

      const session = await portalLogin(request, { email, password, tenantId })
      const oversizedBody = JSON.stringify({ padding: 'x'.repeat(BODY_LIMIT_BYTES * 4) })
      expect(Buffer.byteLength(oversizedBody)).toBeGreaterThan(BODY_LIMIT_BYTES)

      const declared = await request.post(PORTAL_REQUESTS_PATH, {
        headers: portalCookieHeaders(session, {
          Origin: origin,
          'Content-Type': 'application/json',
          'Idempotency-Key': `oversize-declared-${suffix}`,
        }),
        data: oversizedBody,
      })
      const declaredBody = await readJsonSafe<{ code?: string; error?: string }>(declared)
      expect(declared.status(), JSON.stringify(declaredBody)).toBe(413)
      expect(declaredBody?.code).toBe('payload_too_large')

      const encoded = new TextEncoder().encode(oversizedBody)
      const chunkSize = 512
      const streamed = await fetch(new URL(PORTAL_REQUESTS_PATH, baseURL), {
        method: 'POST',
        headers: {
          ...portalCookieHeaders(session, {
            Origin: origin,
            'Content-Type': 'application/json',
            'Idempotency-Key': `oversize-streamed-${suffix}`,
          }),
        },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            for (let offset = 0; offset < encoded.byteLength; offset += chunkSize) {
              controller.enqueue(encoded.slice(offset, offset + chunkSize))
            }
            controller.close()
          },
        }),
        duplex: 'half',
      } as RequestInit & { duplex: 'half' })
      const streamedBody = (await streamed.json().then(
        (value: unknown) => value as { code?: string },
        () => null,
      ))
      expect(streamed.status, JSON.stringify(streamedBody)).toBe(413)
      expect(streamedBody?.code).toBe('payload_too_large')

      const listRes = await request.get(PORTAL_REQUESTS_PATH, {
        headers: portalCookieHeaders(session, { Origin: origin }),
      })
      expect(listRes.status()).toBe(200)
      const listBody = await readJsonSafe<{ items?: PortalReceipt[] }>(listRes)
      expect(listBody?.items ?? [], 'an oversized body must not record a removal request').toEqual([])

      const accepted = await request.post(PORTAL_REQUESTS_PATH, {
        headers: portalCookieHeaders(session, {
          Origin: origin,
          'Idempotency-Key': `oversize-control-${suffix}`,
        }),
        data: {},
      })
      const acceptedBody = await readJsonSafe<PortalReceipt>(accepted)
      expect(accepted.status(), JSON.stringify(acceptedBody)).toBe(201)
      expect(acceptedBody?.receipt).toMatch(/^PRV-/)
      if (acceptedBody?.receipt) receipts.push(acceptedBody.receipt)
    } finally {
      if (process.env.DATABASE_URL && customerUserId) {
        await withClient(async (client) => {
          const { rows } = await client.query<{ id: string }>(
            'select id from privacy_requests where requester_actor_id = $1 or receipt = any($2::text[])',
            [customerUserId, receipts],
          )
          for (const row of rows) {
            await client.query('delete from privacy_request_events where request_id = $1', [row.id])
            await client.query('delete from privacy_request_actions where request_id = $1', [row.id])
            await client.query('delete from privacy_requests where id = $1', [row.id])
          }
        }).catch(() => undefined)
      }
      if (customerUserId) {
        await staffRequest('DELETE', `/api/customer_accounts/admin/users/${customerUserId}`).catch(() => undefined)
      }
      if (roleId) {
        await staffRequest('DELETE', `/api/customer_accounts/admin/roles/${roleId}`).catch(() => undefined)
      }
      await deleteOrganizationIfExists(request, staffToken, organizationId)
    }
  })
})
