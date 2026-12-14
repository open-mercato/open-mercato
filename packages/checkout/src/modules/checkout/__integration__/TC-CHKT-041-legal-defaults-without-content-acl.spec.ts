import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'content'],
}

/**
 * TC-CHKT-041: An admin holding ONLY `checkout.create` (no `content.*` ACL) receives
 * tenant legal document prefill defaults through the checkout-owned route
 * `GET /api/checkout/legal-document-defaults`, while direct calls to
 * `GET /api/content/legal-documents/current` are forbidden (403).
 */
test.describe('TC-CHKT-041: Checkout legal defaults without content ACL', () => {
  test('returns published tenant defaults to a checkout-only admin who lacks content ACL', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const password = 'StrongSecret123!'
    const publisherEmail = `qa-tc-chkt-041-pub-${stamp}@example.test`
    const checkoutOnlyEmail = `qa-tc-chkt-041-only-${stamp}@example.test`

    let tenantId: string | null = null
    let orgId: string | null = null
    let publisherUserId: string | null = null
    let checkoutOnlyUserId: string | null = null

    try {
      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA Chkt 041 ${stamp}` },
      })
      expect(tenantRes.status()).toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'tenant id')

      const orgRes = await apiRequest(request, 'POST', '/api/directory/organizations', {
        token: superadminToken,
        headers: {
          Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
        },
        data: { name: `QA Chkt 041 Org ${stamp}`, tenantId },
      })
      expect(orgRes.status()).toBe(201)
      orgId = expectId((await readJsonSafe<{ id?: string }>(orgRes))?.id, 'org id')

      const pubRes = await apiRequest(request, 'POST', '/api/auth/users', {
        token: superadminToken,
        data: { email: publisherEmail, password, organizationId: orgId, name: 'QA Content Publisher' },
      })
      expect(pubRes.status()).toBe(201)
      publisherUserId = expectId((await readJsonSafe<{ id?: string }>(pubRes))?.id, 'publisher user id')

      const onlyRes = await apiRequest(request, 'POST', '/api/auth/users', {
        token: superadminToken,
        data: { email: checkoutOnlyEmail, password, organizationId: orgId, name: 'QA Checkout Only' },
      })
      expect(onlyRes.status()).toBe(201)
      checkoutOnlyUserId = expectId((await readJsonSafe<{ id?: string }>(onlyRes))?.id, 'checkout-only user id')

      await withClient(async (client) => {
        await client.query(
          `insert into user_acls (id, user_id, tenant_id, features_json, organizations_json, is_super_admin, created_at)
           values (gen_random_uuid(), $1, $2, $3::jsonb, null, false, now())`,
          [publisherUserId, tenantId, JSON.stringify(['content.legal_documents.view', 'content.legal_documents.manage'])],
        )
        await client.query(
          `insert into user_acls (id, user_id, tenant_id, features_json, organizations_json, is_super_admin, created_at)
           values (gen_random_uuid(), $1, $2, $3::jsonb, null, false, now())`,
          [checkoutOnlyUserId, tenantId, JSON.stringify(['checkout.create'])],
        )
      })

      const publisherToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, publisherEmail, password))
      const checkoutOnlyToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, checkoutOnlyEmail, password))

      // Publish a tenant Terms document using the content publisher.
      const draftRes = await apiRequest(request, 'POST', '/api/content/legal-documents', {
        token: publisherToken,
        data: {
          kind: 'terms',
          locales: {
            en: { title: `Checkout-Only Terms ${stamp}`, markdown: `# Terms ${stamp}\n\nCheckout terms text.` },
          },
        },
      })
      expect(draftRes.status()).toBe(201)
      const docId = expectId((await readJsonSafe<{ id?: string }>(draftRes))?.id, 'terms doc id')

      const publishRes = await apiRequest(
        request,
        'POST',
        `/api/content/legal-documents/${encodeURIComponent(docId)}/publish`,
        { token: publisherToken, data: {} },
      )
      expect(publishRes.status()).toBe(200)

      // 1. Direct content API call is forbidden for the checkout-only admin (403).
      const directContentRes = await apiRequest(request, 'GET', '/api/content/legal-documents/current', {
        token: checkoutOnlyToken,
      })
      expect(directContentRes.status(), 'checkout-only admin must not access content API directly').toBe(403)

      // 2. Checkout-owned defaults route succeeds (200) and returns the published terms doc.
      const checkoutDefaultsRes = await apiRequest(
        request,
        'GET',
        '/api/checkout/legal-document-defaults?kinds=terms,privacy&locale=en',
        { token: checkoutOnlyToken },
      )
      expect(checkoutDefaultsRes.status(), 'checkout.create holder must receive defaults').toBe(200)
      const body = await readJsonSafe<{ items?: Array<{ kind: string; title: string; markdown: string }> }>(
        checkoutDefaultsRes,
      )
      expect(body?.items).toHaveLength(1)
      expect(body?.items?.[0]).toMatchObject({
        kind: 'terms',
        title: `Checkout-Only Terms ${stamp}`,
      })
      expect(body?.items?.[0]?.markdown).toContain(`Terms ${stamp}`)
    } finally {
      if (tenantId) {
        await withClient(async (client) => {
          await client.query('delete from legal_documents where tenant_id = $1', [tenantId])
        }).catch(() => undefined)
      }
      if (publisherUserId) await deleteUserAclInDb(publisherUserId).catch(() => undefined)
      if (checkoutOnlyUserId) await deleteUserAclInDb(checkoutOnlyUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, publisherUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, checkoutOnlyUserId).catch(() => undefined)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/organizations', orgId).catch(() => undefined)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId).catch(() => undefined)
    }
  })
})
