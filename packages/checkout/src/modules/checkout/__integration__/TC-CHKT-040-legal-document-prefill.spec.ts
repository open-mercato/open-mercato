import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['checkout', 'content', 'directory'],
}

/**
 * TC-CHKT-040: Checkout create-mode pay-link form prefills terms and privacyPolicy
 * from the tenant's published legal documents via GET /api/checkout/legal-document-defaults,
 * preserves per-link customization, and renders the tenant's legalEntity on the public pay page.
 */
test.describe('TC-CHKT-040: Checkout legal document prefill and public pay-page legalEntity footer', () => {
  test('prefills new pay-link form from tenant published legal docs and renders tenant legalEntity footer', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const password = 'StrongSecret123!'
    const email = `qa-tc-chkt-040-${stamp}@example.test`
    const controllerName = `Checkout Merchant ${stamp} GmbH`
    const termsBody = `# Checkout Terms ${stamp}\n\nMerchant terms for ${stamp}.`
    const privacyBody = `# Checkout Privacy ${stamp}\n\nMerchant privacy for ${stamp}.`

    let tenantId: string | null = null
    let orgId: string | null = null
    let userId: string | null = null
    let createdLinkId: string | null = null

    try {
      // 1. Provision isolated tenant + org + user with content, directory, and checkout permissions.
      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA Chkt 040 ${stamp}` },
      })
      expect(tenantRes.status()).toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'tenant id')

      const orgRes = await apiRequest(request, 'POST', '/api/directory/organizations', {
        token: superadminToken,
        headers: {
          Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
        },
        data: { name: `QA Chkt 040 Org ${stamp}`, tenantId },
      })
      expect(orgRes.status()).toBe(201)
      orgId = expectId((await readJsonSafe<{ id?: string }>(orgRes))?.id, 'org id')

      const userRes = await apiRequest(request, 'POST', '/api/auth/users', {
        token: superadminToken,
        data: { email, password, organizationId: orgId, name: 'QA Checkout Legal Admin' },
      })
      expect(userRes.status()).toBe(201)
      userId = expectId((await readJsonSafe<{ id?: string }>(userRes))?.id, 'user id')

      await withClient(async (client) => {
        await client.query(
          `insert into user_acls (id, user_id, tenant_id, features_json, organizations_json, is_super_admin, created_at)
           values (gen_random_uuid(), $1, $2, $3::jsonb, null, false, now())`,
          [
            userId,
            tenantId,
            JSON.stringify([
              'content.legal_documents.view',
              'content.legal_documents.manage',
              'directory.legal_entity.manage',
              'checkout.view',
              'checkout.create',
              'checkout.edit',
              'checkout.delete',
            ]),
          ],
        )
      })

      const tenantToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, email, password))

      // 2. Save tenant legal entity and publish both terms and privacy documents.
      const entitySave = await apiRequest(request, 'PUT', '/api/directory/legal-entity', {
        token: tenantToken,
        data: { name: controllerName, email: `billing-${stamp}@merchant.example` },
      })
      expect(entitySave.status()).toBe(200)

      for (const doc of [
        { kind: 'terms', title: `Terms ${stamp}`, markdown: termsBody },
        { kind: 'privacy', title: `Privacy ${stamp}`, markdown: privacyBody },
      ]) {
        const created = await apiRequest(request, 'POST', '/api/content/legal-documents', {
          token: tenantToken,
          data: { kind: doc.kind, locales: { en: { title: doc.title, markdown: doc.markdown } } },
        })
        expect(created.status()).toBe(201)
        const docId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, `${doc.kind} doc id`)
        const pub = await apiRequest(
          request,
          'POST',
          `/api/content/legal-documents/${encodeURIComponent(docId)}/publish`,
          { token: tenantToken, data: {} },
        )
        expect(pub.status()).toBe(200)
      }

      // 3. Verify GET /api/checkout/legal-document-defaults returns both published docs.
      const defaultsRes = await apiRequest(request, 'GET', '/api/checkout/legal-document-defaults', {
        token: tenantToken,
      })
      expect(defaultsRes.status()).toBe(200)
      const defaultsBody = await readJsonSafe<{ items?: Array<{ kind: string; title: string; markdown: string }> }>(
        defaultsRes,
      )
      expect(defaultsBody?.items?.map((i) => i.kind).sort()).toEqual(['privacy', 'terms'])

      // 4. Open /backend/checkout/pay-links/create and verify form prefills the published terms & privacy.
      await acknowledgeGlobalNotices(page)
      await setAuthSessionCookies(page, tenantToken)
      await page.goto('/backend/checkout/pay-links/create')
      await expect(page.getByRole('textbox', { name: 'Terms and conditions' })).toHaveValue(`Terms ${stamp}`)
      await expect(page.getByText(`Merchant terms for ${stamp}.`)).toBeVisible()
      await page.getByRole('tab', { name: 'Privacy' }).click()
      await expect(page.getByRole('textbox', { name: 'Privacy policy' })).toHaveValue(`Privacy ${stamp}`)
      await expect(page.getByText(`Merchant privacy for ${stamp}.`)).toBeVisible()

      // 5. Create an active pay link and confirm public pay API + UI include tenant legalEntity footer.
      const linkRes = await apiRequest(request, 'POST', '/api/checkout/links', {
        token: tenantToken,
        data: {
          name: `QA Legal Pay Link ${stamp}`,
          title: `Merchant Checkout ${stamp}`,
          pricingMode: 'fixed',
          fixedPriceAmount: 25,
          fixedPriceCurrencyCode: 'USD',
          fixedPriceIncludesTax: true,
          gatewayProviderKey: 'mock',
          status: 'active',
          legalDocuments: {
            terms: { title: `Per-Link Terms ${stamp}`, markdown: 'Custom per-link terms override.', required: true },
            privacyPolicy: { title: `Privacy ${stamp}`, markdown: privacyBody, required: true },
          },
        },
      })
      expect(linkRes.status()).toBe(201)
      const linkBody = await readJsonSafe<{ id?: string; slug?: string }>(linkRes)
      createdLinkId = linkBody?.id ?? null
      expect(linkBody?.slug).toBeTruthy()

      const { status: publicPayStatus, body: publicPayBody } = await withCredentialIsolatedRequest(async (ctx) => {
        const res = await ctx.get(`/api/checkout/pay/${encodeURIComponent(linkBody!.slug!)}`)
        return {
          status: res.status(),
          body: await readJsonSafe<{
            legalEntity?: { name?: string } | null
            legalDocuments?: { terms?: { title?: string } }
          }>(res),
        }
      })
      expect(publicPayStatus).toBe(200)
      expect(publicPayBody?.legalEntity?.name).toBe(controllerName)
      expect(publicPayBody?.legalDocuments?.terms?.title).toBe(`Per-Link Terms ${stamp}`)

      await page.goto(`/pay/${encodeURIComponent(linkBody!.slug!)}`)
      await expect(page.getByText(controllerName)).toBeVisible()
    } finally {
      if (createdLinkId && tenantId) {
        await withClient(async (client) => {
          await client.query('delete from checkout_links where id = $1', [createdLinkId])
        }).catch(() => undefined)
      }
      if (tenantId) {
        await withClient(async (client) => {
          await client.query('delete from legal_documents where tenant_id = $1', [tenantId])
          await client.query('delete from module_configs where tenant_id = $1', [tenantId])
        }).catch(() => undefined)
      }
      if (userId) await deleteUserAclInDb(userId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, userId).catch(() => undefined)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/organizations', orgId).catch(() => undefined)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId).catch(() => undefined)
    }
  })
})
