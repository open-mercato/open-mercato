import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['search', 'auth', 'directory'],
}

test('TC-SEARCH-020: Search settings loads safely with a malformed organization cookie', async ({ request }) => {
  const administratorToken = await getAuthToken(request, 'superadmin')
  const tenantId = expectId(getTokenContext(administratorToken).tenantId, 'Tenant context is required')
  const fixtureId = randomUUID()
  const email = `qa-search-020-${fixtureId}@example.com`
  const password = `Test-${fixtureId}!`
  let organizationId: string | null = null
  let userId: string | null = null

  try {
    organizationId = await createOrganizationFixture(request, administratorToken, {
      name: `TC-SEARCH-020 ${fixtureId}`,
      tenantId,
    })
    userId = await createUserFixture(request, administratorToken, { email, password, organizationId, roles: [] })
    await setUserAclVisibility(request, administratorToken, {
      userId,
      organizations: [organizationId],
      features: ['search.view', 'search.embeddings.view'],
    })
    const token = await getAuthToken(request, email, password)

    // `/api/search/settings` keeps its safe fallback on malformed selection cookies.
    const unselectedSettings = await apiRequest(request, 'GET', '/api/search/settings', { token })
    expect(unselectedSettings.status()).toBe(200)
    expect(await readJsonSafe(unselectedSettings)).toMatchObject({ settings: expect.any(Object) })

    for (const selectedOrgId of ['all', organizationId, ALL_ORGANIZATIONS_COOKIE_VALUE]) {
      const response = await apiRequestWithSelectedOrg(request, 'GET', '/api/search/settings', { token, selectedOrgId })
      expect(response.status(), `/api/search/settings, selection ${selectedOrgId}`).toBe(200)
      expect(await readJsonSafe(response)).toMatchObject({ settings: expect.any(Object) })
    }

    // `/api/search/embeddings` enforces authorized organization selection: valid org / canonical `__all__`
    // succeed while malformed `om_selected_org=all` fails closed with 422 and clears the stale cookie.
    const unselectedEmbeddings = await apiRequest(request, 'GET', '/api/search/embeddings', { token })
    expect(unselectedEmbeddings.status()).toBe(200)
    expect(await readJsonSafe(unselectedEmbeddings)).toMatchObject({ settings: expect.any(Object) })

    const malformedEmbeddings = await apiRequestWithSelectedOrg(request, 'GET', '/api/search/embeddings', {
      token,
      selectedOrgId: 'all',
    })
    expect(malformedEmbeddings.status(), '/api/search/embeddings, malformed selection all').toBe(422)
    expect(await readJsonSafe(malformedEmbeddings)).toMatchObject({ code: 'organization_selection_invalid' })
    expect(malformedEmbeddings.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')
    expect(malformedEmbeddings.headers()['set-cookie'] ?? '').toContain('Max-Age=0')

    for (const selectedOrgId of [organizationId, ALL_ORGANIZATIONS_COOKIE_VALUE]) {
      const response = await apiRequestWithSelectedOrg(request, 'GET', '/api/search/embeddings', { token, selectedOrgId })
      expect(response.status(), `/api/search/embeddings, selection ${selectedOrgId}`).toBe(200)
      expect(await readJsonSafe(response)).toMatchObject({ settings: expect.any(Object) })
    }
  } finally {
    await deleteUserIfExists(request, administratorToken, userId)
    await deleteOrganizationIfExists(request, administratorToken, organizationId)
  }
})
