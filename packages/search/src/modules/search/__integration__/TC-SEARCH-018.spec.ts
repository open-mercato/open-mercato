import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

type SearchSettingsResponse = {
  settings?: {
    strategies?: Array<{ id?: unknown; available?: unknown }>
  }
}

type SearchResponse = {
  results?: Array<{ entityId?: unknown; recordId?: unknown; url?: string }>
}

const COMPANY_ENTITY = 'customers:customer_company_profile'
const PERSON_ENTITY = 'customers:customer_person_profile'

async function readJson<T>(response: APIResponse): Promise<T> {
  return ((await readJsonSafe<T>(response)) ?? {}) as T
}

async function countFulltextHits(
  request: APIRequestContext,
  token: string,
  entityId: string,
  customerId: string,
): Promise<number> {
  const params = new URLSearchParams({ q: customerId, limit: '10', strategies: 'fulltext', entityTypes: entityId })
  const response = await apiRequest(request, 'GET', `/api/search/search?${params.toString()}`, { token })
  if (!response.ok()) return -1
  const body = await readJson<SearchResponse>(response)
  const results = Array.isArray(body.results) ? body.results : []
  return results.filter((result) => result.entityId === entityId && result.url?.endsWith(`/${customerId}`)).length
}

/**
 * TC-SEARCH-018: reindexing one entity type keeps the other entity types searchable.
 *
 * Meilisearch keeps one index per tenant shared by every entity type and organization.
 * POST /api/search/reindex with an `entityId` must clear and rebuild only that entity's
 * documents; it must not drop the tenant index and leave other entity types unsearchable.
 * Meilisearch applies an index's writes in order, so once the person rebuilt by the people
 * reindex is searchable, any deletion that reindex issued has been applied as well.
 * Skips when the environment has no fulltext (Meilisearch) backend.
 */
test.describe('TC-SEARCH-018: entity-scoped fulltext reindex keeps other entity types searchable', () => {
  test('reindexing people keeps an indexed company in fulltext results', async ({ request }) => {
    test.slow()
    let token: string | null = null
    let companyId: string | null = null
    let personId: string | null = null
    const stamp = Date.now()
    const companyName = `QATCSEARCH015${stamp}`
    const personName = `QATCSEARCH015P${stamp}`

    try {
      token = await getAuthToken(request, 'admin')
      const authToken = token

      const settingsResponse = await apiRequest(request, 'GET', '/api/search/settings', { token: authToken })
      expect(settingsResponse.ok()).toBeTruthy()
      const settings = await readJson<SearchSettingsResponse>(settingsResponse)
      const strategies = Array.isArray(settings.settings?.strategies) ? settings.settings.strategies : []
      if (!strategies.some((strategy) => strategy.id === 'fulltext' && strategy.available === true)) {
        test.skip(true, 'Fulltext strategy is not available in this environment')
        return
      }

      await apiRequest(request, 'POST', '/api/search/reindex/cancel', { token: authToken }).catch(() => undefined)

      const company = await createCompanyFixture(request, authToken, companyName)
      companyId = company
      const person = await createPersonFixture(request, authToken, {
        firstName: 'QA',
        lastName: personName,
        displayName: personName,
      })

      personId = person

      const companyReindex = await apiRequest(request, 'POST', '/api/search/reindex', {
        token: authToken,
        data: { entityId: COMPANY_ENTITY, useQueue: false },
      })
      expect(companyReindex.status(), 'company reindex must succeed').toBe(200)

      await expect
        .poll(() => countFulltextHits(request, authToken, COMPANY_ENTITY, company), { timeout: 30_000 })
        .toBe(1)

      const personReindex = await apiRequest(request, 'POST', '/api/search/reindex', {
        token: authToken,
        data: { entityId: PERSON_ENTITY, useQueue: false },
      })
      expect(personReindex.status(), 'entity-scoped reindex must succeed').toBe(200)

      await expect
        .poll(() => countFulltextHits(request, authToken, PERSON_ENTITY, person), { timeout: 30_000 })
        .toBe(1)
      expect(
        await countFulltextHits(request, authToken, COMPANY_ENTITY, company),
        `company must stay searchable after reindexing ${PERSON_ENTITY}`,
      ).toBe(1)
    } finally {
      if (token) {
        await apiRequest(request, 'POST', '/api/search/reindex/cancel', { token }).catch(() => undefined)
      }
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
