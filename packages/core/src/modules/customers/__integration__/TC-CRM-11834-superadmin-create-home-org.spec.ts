import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type CreateBody = { id?: string | null; error?: string }
type ListBody = { items?: Array<{ id?: string; organization_id?: string | null }> }

function personPayload(label: string) {
  const stamp = randomUUID().slice(0, 8)
  return {
    firstName: 'QA',
    lastName: `${label}-${stamp}`,
    displayName: `QA ${label} ${stamp}`,
    primaryEmail: `qa.tc-crm-11834.${label}.${stamp}@example.com`,
  }
}

test.describe('TC-CRM-11834: superadmin creates a person with no organization selected', () => {
  test('lands in the home organization without a selection and keeps refusing under "All organizations"', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const { organizationId: homeOrganizationId } = getTokenContext(token)
    expectId(homeOrganizationId, 'Superadmin token should carry a home organization')
    const createdIds: string[] = []
    try {
      const created = await withCredentialIsolatedRequest(async (isolated) => {
        const response = await apiRequest(isolated, 'POST', '/api/customers/people', { token, data: personPayload('no-selection') })
        return { status: response.status(), body: await readJsonSafe<CreateBody>(response) }
      })
      expect(created.status, 'POST without a selected organization should create the person').toBe(201)
      const createdId = expectId(created.body?.id, 'Create response should include the person id')
      createdIds.push(createdId)

      const listResponse = await apiRequest(request, 'GET', `/api/customers/people?ids=${createdId}`, {
        token,
        headers: { Cookie: `om_selected_org=${homeOrganizationId}` },
      })
      expect(listResponse.status()).toBe(200)
      const listBody = await readJsonSafe<ListBody>(listResponse)
      const listed = (listBody?.items ?? []).find((item) => item.id === createdId)
      expect(listed?.organization_id, 'The person should belong to the home organization').toBe(homeOrganizationId)

      const allOrganizations = await apiRequest(request, 'POST', '/api/customers/people', {
        token,
        data: personPayload('all-orgs'),
        headers: { Cookie: 'om_selected_org=__all__' },
      })
      const unexpected = await readJsonSafe<CreateBody>(allOrganizations)
      if (typeof unexpected?.id === 'string') createdIds.push(unexpected.id)
      expect(allOrganizations.status(), 'An explicit "All organizations" choice should still refuse the create').toBe(400)
    } finally {
      for (const id of createdIds) await deletePersonIfExists(request, token, id)
    }
  })
})
