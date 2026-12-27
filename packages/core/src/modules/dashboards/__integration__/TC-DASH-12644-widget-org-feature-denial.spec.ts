import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['dashboards', 'customers', 'directory', 'auth'] }

/**
 * TC-DASH-12644: widget data is denied when the caller's role lacks the widget entity's
 * feature in the selected organization (PR #12644, dashboards widget-data org-scoped RBAC).
 *
 * The actor holds two roles: one scoped to organization A that grants `customers.deals.view`,
 * and one scoped to organization B that grants only `analytics.view`. Both the single
 * (`/api/dashboards/widgets/data`) and the batch (`/api/dashboards/widgets/data/batch`) routes
 * must refuse `customers:deals` when B is selected, and answer with A's own data when A is
 * selected.
 */

const API = {
  single: '/api/dashboards/widgets/data',
  batch: '/api/dashboards/widgets/data/batch',
}

const dealCountRequest = { entityType: 'customers:deals', metric: { field: 'id', aggregate: 'count' } }

type WidgetResponse = { value?: number | null; error?: string }
type BatchResponse = {
  results?: Array<{ id: string; ok: boolean; error?: string; data?: { value?: number | null } }>
}

async function fetchSingle(request: APIRequestContext, token: string, selectedOrgId: string) {
  const response = await apiRequestWithSelectedOrg(request, 'POST', API.single, {
    token,
    selectedOrgId,
    data: dealCountRequest,
  })
  return { status: response.status(), body: await readJsonSafe<WidgetResponse>(response) }
}

async function fetchBatch(request: APIRequestContext, token: string, selectedOrgId: string) {
  const response = await apiRequestWithSelectedOrg(request, 'POST', API.batch, {
    token,
    selectedOrgId,
    data: { requests: [{ id: 'deals', request: dealCountRequest }] },
  })
  return { status: response.status(), body: await readJsonSafe<BatchResponse>(response) }
}

test.describe('TC-DASH-12644: widget data honours the selected organization feature grant', () => {
  test('single and batch widget data deny an org whose role lacks the entity feature', async ({ request }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superToken)
    const stamp = randomUUID().slice(0, 8)
    const email = `qa-dash-12644-${stamp}@example.com`
    const password = `Aa1!${randomUUID()}`
    let orgA: string | null = null
    let orgB: string | null = null
    let grantingRoleId: string | null = null
    let limitedRoleId: string | null = null
    let userId: string | null = null
    let dealId: string | null = null

    try {
      orgA = await createOrganizationFixture(request, superToken, { name: `QA DASH-12644 A ${stamp}`, tenantId })
      orgB = await createOrganizationFixture(request, superToken, { name: `QA DASH-12644 B ${stamp}`, tenantId })

      grantingRoleId = await createRoleFixture(request, superToken, { name: `qa-dash-12644-a-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superToken, {
        roleId: grantingRoleId,
        features: ['analytics.view', 'dashboards.view', 'customers.deals.view'],
        organizations: [orgA],
      })
      limitedRoleId = await createRoleFixture(request, superToken, { name: `qa-dash-12644-b-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superToken, {
        roleId: limitedRoleId,
        features: ['analytics.view', 'dashboards.view'],
        organizations: [orgB],
      })
      userId = await createUserFixture(request, superToken, {
        email,
        password,
        organizationId: orgA,
        roles: [grantingRoleId, limitedRoleId],
        name: `QA DASH-12644 ${stamp}`,
      })
      const token = await getAuthToken(request, email, password)

      const dealResponse = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/deals', {
        token: superToken,
        selectedOrgId: orgA,
        data: { title: `QA DASH-12644 deal ${stamp}`, valueAmount: 10, valueCurrency: 'USD' },
      })
      expect(dealResponse.status(), 'create deal in organization A').toBe(201)
      dealId = expectId((await readJsonSafe<{ id?: string }>(dealResponse))?.id, 'deal id')

      const deniedSingle = await fetchSingle(request, token, orgB)
      expect(deniedSingle.status, 'single widget data in org B must be forbidden').toBe(403)
      expect(deniedSingle.body?.error).toBe('Forbidden')

      const deniedBatch = await fetchBatch(request, token, orgB)
      expect(deniedBatch.status, 'batch answers 200 with a per-widget result').toBe(200)
      expect(deniedBatch.body?.results).toEqual([
        expect.objectContaining({ id: 'deals', ok: false, error: 'Forbidden' }),
      ])

      const allowedSingle = await fetchSingle(request, token, orgA)
      expect(allowedSingle.status, 'single widget data in org A is allowed').toBe(200)
      expect(allowedSingle.body?.value).toBe(1)

      const allowedBatch = await fetchBatch(request, token, orgA)
      expect(allowedBatch.status).toBe(200)
      expect(allowedBatch.body?.results).toEqual([
        expect.objectContaining({ id: 'deals', ok: true, data: expect.objectContaining({ value: 1 }) }),
      ])
    } finally {
      await deleteEntityIfExists(request, superToken, '/api/customers/deals', dealId)
      await deleteUserIfExists(request, superToken, userId)
      await deleteRoleIfExists(request, superToken, limitedRoleId)
      await deleteRoleIfExists(request, superToken, grantingRoleId)
      await deleteOrganizationIfExists(request, superToken, orgB)
      await deleteOrganizationIfExists(request, superToken, orgA)
    }
  })
})
