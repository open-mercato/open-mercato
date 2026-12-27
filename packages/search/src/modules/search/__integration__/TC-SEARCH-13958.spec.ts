import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'search'] }

/**
 * TC-SEARCH-13958: deleting an interaction created with another record's id must not remove that
 * record from full-text search.
 *
 * Interactions are never indexed, but the stock Meilisearch driver keys documents by the bare
 * record id, so before the fix the interaction's delete removed the company document that shared
 * the id. Runs only where the full-text strategy is available (for example `MEILISEARCH_HOST`).
 */

const COMPANY_ENTITY = 'customers:customer_company_profile'
const INTERACTIONS = '/api/customers/interactions'
const COMPANIES = '/api/customers/companies'

type SearchSettingsResponse = { settings?: { strategies?: Array<{ id?: unknown; available?: unknown }> } }
type SearchResponse = { results?: Array<{ entityId?: unknown; recordId?: unknown }> }

async function fulltextHasCompany(request: APIRequestContext, token: string, query: string, companyId: string) {
  const params = new URLSearchParams({ q: query, limit: '10', strategies: 'fulltext', entityTypes: COMPANY_ENTITY })
  const response = await apiRequest(request, 'GET', `/api/search/search?${params.toString()}`, { token })
  if (!response.ok()) return `status:${response.status()}`
  const body = (await readJsonSafe<SearchResponse>(response)) ?? {}
  const results = Array.isArray(body.results) ? body.results : []
  return results.some((result) => result.entityId === COMPANY_ENTITY && result.recordId === companyId)
    ? 'found'
    : 'missing'
}

test.describe('TC-SEARCH-13958: interaction delete keeps other records in full-text search', () => {
  test('a company stays searchable after an interaction reusing its id is deleted', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const settingsResponse = await apiRequest(request, 'GET', '/api/search/settings', { token })
    expect(settingsResponse.ok()).toBeTruthy()
    const settings = (await readJsonSafe<SearchSettingsResponse>(settingsResponse)) ?? {}
    const strategies = Array.isArray(settings.settings?.strategies) ? settings.settings.strategies : []
    test.skip(
      !strategies.some((strategy) => strategy.id === 'fulltext' && strategy.available === true),
      'Full-text strategy is not available in this environment',
    )

    const marker = `QATCSEARCH13958${Date.now()}`
    let companyId: string | null = null
    let interactionId: string | null = null
    try {
      companyId = await createCompanyFixture(request, token, marker)
      const victimId = companyId
      await expect.poll(() => fulltextHasCompany(request, token, marker, victimId), { timeout: 20_000 }).toBe('found')

      const created = await apiRequest(request, 'POST', INTERACTIONS, {
        token,
        data: { id: victimId, interactionType: 'task', title: `${marker} colliding task`, status: 'planned' },
      })
      expect(created.status(), 'the interaction is created with the chosen id').toBe(201)
      interactionId = victimId

      const deleted = await apiRequest(request, 'DELETE', `${INTERACTIONS}?id=${encodeURIComponent(victimId)}`, { token })
      expect(deleted.ok(), 'the interaction delete succeeds').toBeTruthy()
      interactionId = null

      // Search deletes run asynchronously: keep checking for a while that the company survives.
      const deadline = Date.now() + 8_000
      while (Date.now() < deadline) {
        expect(await fulltextHasCompany(request, token, marker, victimId)).toBe('found')
        await new Promise((resolve) => setTimeout(resolve, 1_000))
      }

      // Positive control: deletes are processed in this environment, so the check above is meaningful.
      const companyDeleted = await apiRequest(request, 'DELETE', `${COMPANIES}?id=${encodeURIComponent(victimId)}`, { token })
      expect(companyDeleted.ok()).toBeTruthy()
      companyId = null
      await expect.poll(() => fulltextHasCompany(request, token, marker, victimId), { timeout: 20_000 }).toBe('missing')
    } finally {
      await deleteEntityIfExists(request, token, INTERACTIONS, interactionId)
      await deleteEntityIfExists(request, token, COMPANIES, companyId)
    }
  })
})
