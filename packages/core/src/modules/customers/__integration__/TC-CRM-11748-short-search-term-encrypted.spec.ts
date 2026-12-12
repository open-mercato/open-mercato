import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'

export const integrationMeta = { dependsOnModules: ['customers', 'directory'] }

const PEOPLE = '/api/customers/people'
const COMPANIES = '/api/customers/companies'
const DEALS = '/api/customers/deals'

const SHORT_TERM = 'qj'

type ListResponse = { items?: Array<{ id?: string }>; total?: number }

async function searchList(request: APIRequestContext, token: string, path: string, search: string) {
  const { tenantId, organizationId } = getTokenContext(token)
  const response = await apiRequest(request, 'GET', `${path}?page=1&pageSize=20&search=${encodeURIComponent(search)}`, {
    token,
    headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` },
  })
  expect(response.status(), `GET ${path} search should return 200`).toBe(200)
  const body = (await readJsonSafe<ListResponse>(response)) ?? {}
  return { ids: (body.items ?? []).map((item) => item.id), total: body.total }
}

/**
 * TC-CRM-11748: a search term shorter than the minimum token length on an encrypted tenant.
 *
 * The People, Companies and Deals list searches only cover encrypted columns, which are searched
 * through the token index. A term like `qj` yields no token hashes, and the People/Companies
 * fallback `$or` of ILIKE filters used to drop those leaves, so the list returned every record in
 * the tenant (slowly, up to the count cap). It must match nothing instead.
 */
test.describe('TC-CRM-11748: short search term on encrypted customer lists', () => {
  test.skip(!isTenantDataEncryptionEnabled(), 'Tenant data encryption must be enabled for the integration app')

  test('a term shorter than the minimum token length returns no rows on People, Companies and Deals', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `crm11748${Date.now()}`
    let personId: string | null = null
    let companyId: string | null = null
    let dealId: string | null = null

    try {
      personId = await createPersonFixture(request, token, {
        firstName: 'Shortterm',
        lastName: marker,
        displayName: `Person ${marker}`,
      })
      companyId = await createCompanyFixture(request, token, `Company ${marker}`)
      dealId = await createDealFixture(request, token, { title: `Deal ${marker}`, companyIds: [companyId] })

      const created: Array<[string, string]> = [[PEOPLE, personId], [COMPANIES, companyId], [DEALS, dealId]]
      for (const [path, id] of created) {
        await expect
          .poll(async () => (await searchList(request, token, path, marker)).ids, { timeout: 30_000 })
          .toEqual([id])
      }

      for (const [path, id] of created) {
        const result = await searchList(request, token, path, SHORT_TERM)
        expect(result.ids, `${path} must not return the unrelated fixture for "${SHORT_TERM}"`).not.toContain(id)
        expect(result, `${path} must match nothing for "${SHORT_TERM}"`).toEqual({ ids: [], total: 0 })
      }
    } finally {
      await deleteEntityIfExists(request, token, DEALS, dealId)
      await deleteEntityIfExists(request, token, PEOPLE, personId)
      await deleteEntityIfExists(request, token, COMPANIES, companyId)
    }
  })
})
