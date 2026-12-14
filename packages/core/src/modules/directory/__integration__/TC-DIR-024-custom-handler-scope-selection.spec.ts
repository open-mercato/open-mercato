import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import polishTranslations from '../i18n/pl.json' with { type: 'json' }

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'attachments', 'payment_gateways', 'data_sync', 'integrations', 'inbox_ops'],
}

test('TC-DIR-024: custom handlers preserve rejected-selection recovery through dispatcher and route catches', async ({ request }) => {
  const administratorToken = await getAuthToken(request, 'superadmin')
  const tenantId = expectId(getTokenContext(administratorToken).tenantId, 'Tenant context is required')
  const fixtureId = randomUUID()
  let organizationId: string | null = null
  let otherOrganizationId: string | null = null
  let userId: string | null = null

  try {
    organizationId = await createOrganizationFixture(request, administratorToken, {
      name: `TC-DIR-024 Allowed ${fixtureId}`,
      tenantId,
    })
    otherOrganizationId = await createOrganizationFixture(request, administratorToken, {
      name: `TC-DIR-024 Inaccessible ${fixtureId}`,
      tenantId,
    })
    const email = `qa-dir-024-${fixtureId}@example.com`
    const password = `Test-${fixtureId}!`
    userId = await createUserFixture(request, administratorToken, {
      email,
      password,
      organizationId,
      roles: [],
    })
    await setUserAclVisibility(request, administratorToken, {
      userId,
      organizations: [organizationId],
      features: ['attachments.view', 'payment_gateways.view', 'inbox_ops.log.view', 'data_sync.run'],
    })
    const token = await getAuthToken(request, email, password)
    const readPaths = ['/api/payment_gateways/providers', '/api/inbox_ops/emails?pageSize=1', '/api/attachments/library?pageSize=1']
    const writePath = `/api/data_sync/runs/${randomUUID()}/cancel`

    for (const rejectedOrganizationId of [otherOrganizationId, randomUUID(), 'all']) {
      const headers = { Cookie: `om_selected_org=${rejectedOrganizationId}; locale=pl` }
      for (const path of readPaths) {
        const response = await apiRequest(request, 'GET', path, { token, headers })
        expect(response.status(), path).toBe(422)
        expect(await readJsonSafe(response)).toMatchObject({
          code: 'organization_selection_invalid',
          error: polishTranslations['directory.errors.organizationSelectionInvalid'],
        })
        expect(response.headers()['set-cookie'], path).toContain('om_selected_org=;')
      }

      const writeResponse = await apiRequest(request, 'POST', writePath, { token, headers })
      expect(writeResponse.status()).toBe(422)
      expect(await readJsonSafe(writeResponse)).toMatchObject({ code: 'organization_selection_invalid' })
      expect(writeResponse.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')
    }

    for (const path of readPaths) {
      const response = await apiRequest(request, 'GET', path, {
        token,
        headers: { Cookie: `om_selected_org=${organizationId}` },
      })
      expect(response.status(), `permitted selection must still load ${path}`).toBe(200)
    }
    const validWriteResponse = await apiRequest(request, 'POST', writePath, {
      token,
      headers: { Cookie: `om_selected_org=${organizationId}` },
    })
    expect(validWriteResponse.status(), 'a valid selection reaches the missing-run lookup').toBe(404)
  } finally {
    await deleteUserIfExists(request, administratorToken, userId)
    await deleteOrganizationIfExists(request, administratorToken, otherOrganizationId)
    await deleteOrganizationIfExists(request, administratorToken, organizationId)
  }
})
