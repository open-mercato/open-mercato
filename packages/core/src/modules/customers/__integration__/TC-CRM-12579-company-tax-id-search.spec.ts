import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'

export const integrationMeta = { dependsOnModules: ['customers', 'search'] }

const COMPANIES = '/api/customers/companies'

test('TC-CRM-12579: encrypted company tax ID is searchable through tokens', async ({ request }) => {
  test.skip(!isTenantDataEncryptionEnabled(), 'Tenant data encryption must be enabled for the integration app')
  const token = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(token)
  const headers = { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
  const taxId = `QA${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const displayName = `QA company ${randomUUID()}`
  let companyId: string | null = null

  try {
    const created = await apiRequest(request, 'POST', COMPANIES, { token, headers, data: { displayName, taxId } })
    expect(created.status()).toBe(201)
    const company = await readJsonSafe<{ entityId?: string; id?: string }>(created)
    companyId = expectId(company?.entityId ?? company?.id, 'company ID')

    await expect.poll(async () => {
      const response = await apiRequest(request, 'GET', `${COMPANIES}?search=${encodeURIComponent(taxId)}`, { token, headers })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ items?: Array<{ id: string }> }>(response)
      return body?.items?.map(({ id }) => id)
    }, { timeout: 30_000 }).toContain(companyId)

    const params = new URLSearchParams({ q: taxId, strategies: 'tokens', entityTypes: 'customers:customer_company_profile' })
    await expect.poll(async () => {
      const response = await apiRequest(request, 'GET', `/api/search/search?${params}`, { token, headers })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ results?: Array<{ source: string; url?: string }> }>(response)
      return body?.results
    }, { timeout: 30_000 }).toContainEqual(expect.objectContaining({
      source: 'tokens',
      url: `/backend/customers/companies-v2/${companyId}`,
    }))
  } finally {
    await deleteEntityIfExists(request, token, COMPANIES, companyId)
  }
})
