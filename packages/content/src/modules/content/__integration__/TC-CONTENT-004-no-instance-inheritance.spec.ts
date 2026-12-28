import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  LEGAL_DOCUMENTS_CURRENT_PATH,
  LEGAL_DOCUMENT_DOMAINS_PATH,
  LEGAL_ENTITY_PATH,
  cleanupIsolatedTenantActor,
  createAndPublishLegalDocument,
  createIsolatedTenantActor,
  fetchPublicLegalPage,
  hardDeleteDomainBindingsById,
  hardDeleteLegalDocumentsById,
  uniqueStamp,
  type IsolatedTenantFixture,
} from './helpers/legalFixtures'

export const integrationMeta = {
  dependsOnModules: ['content', 'directory'],
  optionalModules: ['checkout'],
}

/**
 * TC-CONTENT-004: Tenant never inherits instance legal documents or instance legal_entity
 * across public pages, resolver API, directory legal-entity API, and checkout prefill/footer.
 */
test.describe('TC-CONTENT-004: Tenant never inherits instance rows across consuming surfaces', () => {
  test('isolates unconfigured tenant from instance documents and instance legal entity', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    const instanceMarker = `INSTANCE-ONLY-MARKER-${stamp}`
    const instanceEntityName = `Instance Vendor Corp ${stamp}`
    const tenantHost = `tc-content-004-${stamp}.legal-it.example`
    let unconfiguredTenant: IsolatedTenantFixture | null = null
    let instanceDocId: string | null = null
    let bindingId: string | null = null
    let createdLinkId: string | null = null
    let previousInstanceLegalEntity: unknown = undefined

    try {
      // Snapshot any existing instance legal_entity so we restore cleanly.
      const prevRow = await withClient(async (client) => {
        const res = await client.query<{ value_json: unknown }>(
          `select value_json from module_configs where module_id = 'directory' and name = 'legal_entity' and tenant_id is null limit 1`,
        )
        return res.rows[0] ?? null
      })
      previousInstanceLegalEntity = prevRow ? prevRow.value_json : undefined

      // 1. Configure instance legal_entity and publish an instance privacy document.
      const getInstanceEntity = await apiRequest(request, 'GET', `${LEGAL_ENTITY_PATH}?scope=instance`, {
        token: superadminToken,
      })
      expect(getInstanceEntity.status()).toBe(200)
      const instanceEntityBody = await readJsonSafe<{ updatedAt?: string | null }>(getInstanceEntity)

      const saveInstanceEntity = await apiRequest(request, 'PUT', LEGAL_ENTITY_PATH, {
        token: superadminToken,
        headers: instanceEntityBody?.updatedAt
          ? { 'x-om-ext-optimistic-lock-expected-updated-at': instanceEntityBody.updatedAt }
          : undefined,
        data: {
          scope: 'instance',
          name: instanceEntityName,
          email: `privacy-${stamp}@vendor.example`,
        },
      })
      expect(saveInstanceEntity.status(), 'saving instance legal entity should return 200').toBe(200)

      const instanceDoc = await createAndPublishLegalDocument(request, superadminToken, {
        kind: 'privacy',
        title: `Instance Privacy ${stamp}`,
        markdown: `# ${instanceMarker}\n\nOperated by {{controllerName}}.`,
        scope: 'instance',
      })
      instanceDocId = instanceDoc.id

      // 2. Create a tenant with neither legal documents nor legal_entity configured.
      unconfiguredTenant = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-004',
        features: [
          'content.legal_documents.view',
          'directory.legal_entity.manage',
          'checkout.view',
          'checkout.create',
          'checkout.edit',
          'checkout.delete',
        ],
      })

      const bindRes = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname: tenantHost, tenantId: unconfiguredTenant.tenantId },
      })
      expect(bindRes.status()).toBe(201)
      bindingId = expectId((await readJsonSafe<{ id?: string }>(bindRes))?.id, 'domain binding id')

      // 3. Public page on tenant's bound host -> neutral sample + warning banner; ZERO instance text.
      const publicPage = await fetchPublicLegalPage('/privacy', tenantHost)
      expect(publicPage.status).toBe(200)
      expect(publicPage.html).toContain('data-testid="legal-sample-banner"')
      expect(publicPage.html).not.toContain(instanceMarker)
      expect(publicPage.html).not.toContain(instanceEntityName)

      // 4. Content current resolver -> empty items.
      const currentRes = await apiRequest(
        request,
        'GET',
        `${LEGAL_DOCUMENTS_CURRENT_PATH}?kinds=privacy,terms`,
        { token: unconfiguredTenant.token },
      )
      expect(currentRes.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(currentRes))?.items).toEqual([])

      // 5. Directory legal-entity API -> source: 'none', identity: null (never inherits instance row).
      const entityRes = await apiRequest(request, 'GET', LEGAL_ENTITY_PATH, {
        token: unconfiguredTenant.token,
      })
      expect(entityRes.status()).toBe(200)
      const entityBody = await readJsonSafe<{ source?: string; identity?: unknown }>(entityRes)
      expect(entityBody?.source).toBe('none')
      expect(entityBody?.identity).toBeNull()

      // 6. Checkout prefill defaults -> empty items; checkout public pay page -> legalEntity: null.
      const defaultsRes = await apiRequest(request, 'GET', '/api/checkout/legal-document-defaults', {
        token: unconfiguredTenant.token,
      })
      if (defaultsRes.status() === 200) {
        expect((await readJsonSafe<{ items?: unknown[] }>(defaultsRes))?.items).toEqual([])

        const linkRes = await apiRequest(request, 'POST', '/api/checkout/links', {
          token: unconfiguredTenant.token,
          data: {
            name: `QA No-Inherit Link ${stamp}`,
            title: `QA No-Inherit ${stamp}`,
            pricingMode: 'fixed',
            fixedPriceAmount: 19,
            fixedPriceCurrencyCode: 'USD',
            fixedPriceIncludesTax: true,
            gatewayProviderKey: 'mock',
            status: 'active',
          },
        })
        if (linkRes.status() === 201) {
          const linkBody = await readJsonSafe<{ id?: string; slug?: string }>(linkRes)
          createdLinkId = linkBody?.id ?? null
          if (linkBody?.slug) {
            const { status: payStatus, body: payBody } = await withCredentialIsolatedRequest(async (ctx) => {
              const payRes = await ctx.get(`/api/checkout/pay/${encodeURIComponent(linkBody.slug!)}`)
              return {
                status: payRes.status(),
                body: await readJsonSafe<{ legalEntity?: unknown }>(payRes),
              }
            })
            expect(payStatus).toBe(200)
            expect(payBody?.legalEntity ?? null).toBeNull()
            expect(JSON.stringify(payBody)).not.toContain(instanceEntityName)
          }
        }
      }
    } finally {
      if (createdLinkId && unconfiguredTenant) {
        await apiRequest(request, 'DELETE', `/api/checkout/links/${encodeURIComponent(createdLinkId)}`, {
          token: unconfiguredTenant.token,
        }).catch(() => undefined)
      }
      await hardDeleteDomainBindingsById([bindingId])
      await hardDeleteLegalDocumentsById([instanceDocId])
      await cleanupIsolatedTenantActor(request, superadminToken, unconfiguredTenant)

      // Restore previous instance legal_entity cleanly.
      await withClient(async (client) => {
        if (previousInstanceLegalEntity === undefined) {
          await client.query(
            `delete from module_configs where module_id = 'directory' and name = 'legal_entity' and tenant_id is null`,
          )
        } else {
          await client.query(
            `update module_configs set value_json = $1::jsonb, updated_at = now()
              where module_id = 'directory' and name = 'legal_entity' and tenant_id is null`,
            [JSON.stringify(previousInstanceLegalEntity)],
          )
        }
      }).catch(() => undefined)
    }
  })
})
